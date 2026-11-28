import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
  UpdateCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  AdminDeleteUserCommand,
  AdminUserGlobalSignOutCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { S3Client, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomBytes, randomInt, randomUUID, createHash, timingSafeEqual } from 'node:crypto';

/**
 * Can — aile işlemleri (AppSync özel mutation'ları).
 *  startPairing(familyId)        → ebeveyn 10 dakikalık tablet kodu üretir
 *  claimPairing(code, deviceName) → tablet (oturumsuz) kodla aileye katılır; ona özel cihaz hesabı açılır
 *  joinFamily(code)               → ikinci ebeveyn kendi hesabıyla kodla aileye katılır
 *  removeDevice(familyId, user)   → cihazı aileden çıkarır ve hesabını siler
 *  deleteFamily(familyId)         → ailenin tüm verisini, belgelerini ve cihaz hesaplarını siler
 *  healthDoc* / share*            → sağlık kasası: imzalı yükleme/görüntüleme bağlantıları, doktor paylaşımı (süreli + PIN)
 * Kişisel veri günlüğe yazılmaz.
 */

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const idp = new CognitoIdentityProviderClient({});
const DOC = process.env.DOC_TABLE as string;
const PAIR = process.env.PAIR_TABLE as string;
const POOL = process.env.USER_POOL_ID as string;
const MY = process.env.MY_TABLE as string;
const SHARE = process.env.SHARE_TABLE as string;
const BUCKET = process.env.DOCS_BUCKET as string;
const s3 = new S3Client({});
const MAX_DOC = 20 * 1024 * 1024; // belge başına en çok 20 MB
const DOC_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp'];
const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // karışan karakterler (0/O, 1/I/L) yok
const PAIR_TTL_MS = 10 * 60 * 1000;

type Identity = { sub?: string; username?: string; cognitoIdentityId?: string } | null | undefined;
type Item = Record<string, any>;
type Device = { user: string; owner: string; name: string; at: number };

class UserError extends Error {}

const now = () => new Date().toISOString();

async function getDoc(familyId: string, key: string): Promise<Item | undefined> {
  const r = await ddb.send(new GetCommand({ TableName: DOC, Key: { familyId, key } }));
  return r.Item;
}

async function familyDocs(familyId: string): Promise<Item[]> {
  const items: Item[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: DOC,
        KeyConditionExpression: 'familyId = :f',
        ExpressionAttributeValues: { ':f': familyId },
        ExclusiveStartKey: start,
      }),
    );
    items.push(...((r.Items as Item[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return items;
}

function isMember(item: Item | undefined, id: Identity): boolean {
  const members: string[] = (item && item.members) || [];
  const sub = id && id.sub;
  return !!sub && members.some((m) => m === sub || m.startsWith(sub + '::'));
}

async function requireMember(familyId: string, id: Identity): Promise<Item> {
  const fam = await getDoc(familyId, '_family');
  if (!fam || !isMember(fam, id)) throw new UserError('Bu aileye erişim yetkiniz yok.');
  return fam;
}

/** AWSJSON alanı DynamoDB'de metin ya da harita olarak durabilir; ikisini de destekle. */
function readData(item: Item): { value: Item; asString: boolean } {
  const d = item.data;
  if (typeof d === 'string') {
    try {
      return { value: JSON.parse(d) || {}, asString: true };
    } catch {
      return { value: {}, asString: true };
    }
  }
  return { value: d || {}, asString: false };
}

async function setFamilyDevices(fam: Item, devices: Device[]): Promise<void> {
  const { value, asString } = readData(fam);
  value.devices = devices;
  await ddb.send(
    new UpdateCommand({
      TableName: DOC,
      Key: { familyId: fam.familyId, key: '_family' },
      UpdateExpression: 'SET #d = :d, updatedAt = :u',
      ExpressionAttributeNames: { '#d': 'data' },
      ExpressionAttributeValues: { ':d': asString ? JSON.stringify(value) : value, ':u': now() },
    }),
  );
}

async function setMembers(item: Item, members: string[]): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: DOC,
      Key: { familyId: item.familyId, key: item.key },
      UpdateExpression: 'SET members = :m, updatedAt = :u',
      ExpressionAttributeValues: { ':m': members, ':u': now() },
    }),
  );
}

/** Cihaz hesabının oturumlarını kapatır (yenileme jetonu geçersiz olur) ve hesabı siler. */
async function dropDeviceUser(user: string): Promise<void> {
  try {
    await idp.send(new AdminUserGlobalSignOutCommand({ UserPoolId: POOL, Username: user }));
  } catch {
    /* hesap zaten yok olabilir */
  }
  try {
    await idp.send(new AdminDeleteUserCommand({ UserPoolId: POOL, Username: user }));
  } catch {
    /* hesap zaten silinmiş olabilir */
  }
}

function makeCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHA[randomInt(ALPHA.length)];
  return s;
}

function makePassword(): string {
  // Cognito varsayılan politikası: büyük/küçük harf, rakam, sembol.
  return randomBytes(24).toString('base64url') + 'Aa7!';
}

async function startPairing(args: { familyId: string }, id: Identity) {
  await requireMember(args.familyId, id);
  const code = makeCode();
  const expiresAt = Date.now() + PAIR_TTL_MS;
  await ddb.send(
    new PutCommand({
      TableName: PAIR,
      Item: {
        code,
        familyId: args.familyId,
        expiresAt,
        ttl: Math.floor(expiresAt / 1000) + 3600, // DynamoDB TTL: süresi dolan kodlar kendiliğinden silinir
        createdBy: id && id.sub,
        __typename: 'Pairing',
        createdAt: now(),
        updatedAt: now(),
      },
    }),
  );
  return { code, expiresAt };
}

/** Kodu doğrular ve tüketir (tek kullanımlık); ailenin _family kaydını döndürür. */
async function consumeCode(raw: string): Promise<Item> {
  const code = String(raw || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const fail = async (): Promise<never> => {
    await new Promise((r) => setTimeout(r, 600)); // kaba kuvvet denemelerini yavaşlat
    throw new UserError('Kod geçersiz ya da süresi dolmuş. Ebeveyn telefonundan yeni kod alın.');
  };
  if (code.length !== 8) return fail();
  const r = await ddb.send(new GetCommand({ TableName: PAIR, Key: { code } }));
  const pair = r.Item;
  if (!pair || pair.expiresAt < Date.now()) return fail();
  try {
    await ddb.send(new DeleteCommand({ TableName: PAIR, Key: { code }, ConditionExpression: 'attribute_exists(code)' }));
  } catch {
    return fail();
  }
  const fam = await getDoc(pair.familyId, '_family');
  if (!fam) return fail();
  return fam as Item;
}

async function addMember(familyId: string, owner: string): Promise<void> {
  for (const item of await familyDocs(familyId)) {
    const m: string[] = item.members || [];
    if (!m.includes(owner)) await setMembers(item, [...m, owner]);
  }
}

async function joinFamily(args: { code: string }, id: Identity) {
  if (!id || !id.sub) throw new UserError('Önce giriş yapın.');
  const fam = await consumeCode(args.code);
  const familyId: string = fam.familyId;
  const sample: string = (fam.members && fam.members[0]) || '';
  const owner = sample.includes('::') ? `${id.sub}::${id.username}` : id.sub;
  await addMember(familyId, owner);
  const name = (readData(fam).value.name as string) || 'Ailem';
  await ddb.send(
    new PutCommand({
      TableName: MY,
      Item: { id: randomUUID(), familyId, name, owner, __typename: 'MyFamily', createdAt: now(), updatedAt: now() },
    }),
  );
  return { familyId, name };
}

async function claimPairing(args: { code: string; deviceName?: string | null }) {
  const fam = await consumeCode(args.code);
  const familyId: string = fam.familyId;

  const email = `cihaz-${randomUUID()}@cihaz.can.invalid`;
  const password = makePassword();
  const created = await idp.send(
    new AdminCreateUserCommand({
      UserPoolId: POOL,
      Username: email,
      MessageAction: 'SUPPRESS',
      UserAttributes: [
        { Name: 'email', Value: email },
        { Name: 'email_verified', Value: 'true' },
      ],
    }),
  );
  const username = created.User?.Username as string;
  const sub = created.User?.Attributes?.find((a) => a.Name === 'sub')?.Value as string;
  await idp.send(
    new AdminSetUserPasswordCommand({ UserPoolId: POOL, Username: username, Password: password, Permanent: true }),
  );

  const sample: string = (fam.members && fam.members[0]) || '';
  const owner = sample.includes('::') ? `${sub}::${username}` : sub;
  await addMember(familyId, owner);
  const fresh = (await getDoc(familyId, '_family')) as Item;
  const devices: Device[] = (readData(fresh).value.devices as Device[]) || [];
  devices.push({ user: username, owner, name: String(args.deviceName || 'Tablet').slice(0, 40), at: Date.now() });
  await setFamilyDevices(fresh, devices);
  return { email, password, familyId };
}

async function removeDevice(args: { familyId: string; user: string }, id: Identity) {
  const fam = await requireMember(args.familyId, id);
  const devices: Device[] = (readData(fam).value.devices as Device[]) || [];
  const dev = devices.find((d) => d.user === args.user);
  if (!dev) throw new UserError('Cihaz bulunamadı.');
  for (const item of await familyDocs(args.familyId)) {
    const m: string[] = item.members || [];
    if (m.includes(dev.owner)) await setMembers(item, m.filter((x) => x !== dev.owner));
  }
  await setFamilyDevices({ ...fam, ...(await getDoc(args.familyId, '_family')) }, devices.filter((d) => d.user !== args.user));
  await dropDeviceUser(dev.user);
  return { ok: true };
}

async function deleteFamily(args: { familyId: string }, id: Identity) {
  const fam = await requireMember(args.familyId, id);
  const devices: Device[] = (readData(fam).value.devices as Device[]) || [];
  const docs = await familyDocs(args.familyId);
  for (const item of docs) {
    await ddb.send(new DeleteCommand({ TableName: DOC, Key: { familyId: item.familyId, key: item.key } }));
  }
  for (const d of devices) {
    await dropDeviceUser(d.user);
  }
  await deleteFamilyObjects(args.familyId);
  await deleteFamilyShares(args.familyId);
  // Ebeveynlerin "MyFamily" kayıtlarını da sil (küçük tablo; tarama yeterli).
  let start: Record<string, any> | undefined;
  do {
    const r = await ddb.send(
      new ScanCommand({
        TableName: MY,
        FilterExpression: 'familyId = :f',
        ExpressionAttributeValues: { ':f': args.familyId },
        ExclusiveStartKey: start,
      }),
    );
    for (const it of (r.Items as Item[]) || []) await ddb.send(new DeleteCommand({ TableName: MY, Key: { id: it.id } }));
    start = r.LastEvaluatedKey;
  } while (start);
  return { ok: true, deleted: docs.length };
}

/* ===================== Sağlık kasası ===================== */
const prefixOf = (familyId: string) => `aile/${familyId}/`;
function requireOwnKey(familyId: string, key: string) {
  if (typeof key !== 'string' || !key.startsWith(prefixOf(familyId)) || key.includes('..')) throw new UserError('Belge bulunamadı.');
}
async function healthDocUpload(args: { familyId: string; name: string; contentType: string; size: number }, id: Identity) {
  await requireMember(args.familyId, id);
  const type = String(args.contentType || '').toLowerCase();
  if (!DOC_TYPES.includes(type)) throw new UserError('Bu dosya türü desteklenmiyor. PDF ya da fotoğraf yükleyin.');
  if (!(args.size > 0) || args.size > MAX_DOC) throw new UserError('Dosya en çok 20 MB olabilir.');
  const key = `${prefixOf(args.familyId)}${randomUUID()}`;
  const post = await createPresignedPost(s3, {
    Bucket: BUCKET,
    Key: key,
    Conditions: [['content-length-range', 1, MAX_DOC], ['eq', '$Content-Type', type]],
    Fields: { 'Content-Type': type },
    Expires: 300,
  });
  return { key, url: post.url, fields: post.fields };
}
async function healthDocUrl(args: { familyId: string; key: string }, id: Identity) {
  await requireMember(args.familyId, id);
  requireOwnKey(args.familyId, args.key);
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: args.key }), { expiresIn: 300 });
  return { url };
}
async function healthDocDelete(args: { familyId: string; key: string }, id: Identity) {
  await requireMember(args.familyId, id);
  requireOwnKey(args.familyId, args.key);
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: args.key }));
  return { ok: true };
}
async function deleteFamilyObjects(familyId: string) {
  let token: string | undefined;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefixOf(familyId), ContinuationToken: token }));
    const keys = (r.Contents || []).map((o) => ({ Key: o.Key as string }));
    if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys, Quiet: true } }));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
}
async function familyShares(familyId: string): Promise<Item[]> {
  const out: Item[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await ddb.send(new ScanCommand({ TableName: SHARE, FilterExpression: 'familyId = :f', ExpressionAttributeValues: { ':f': familyId }, ExclusiveStartKey: start }));
    out.push(...((r.Items as Item[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}
async function deleteFamilyShares(familyId: string) {
  for (const it of await familyShares(familyId)) await ddb.send(new DeleteCommand({ TableName: SHARE, Key: { token: it.token } }));
}
const pinHash = (token: string, pin: string) => createHash('sha256').update(`${token}:${pin}`).digest('hex');
function parseJson(v: any) {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v;
}
async function shareCreate(args: { familyId: string; docs: any; summary?: any; hours: number; label?: string | null }, id: Identity) {
  await requireMember(args.familyId, id);
  const hours = [1, 24, 72, 168].includes(Number(args.hours)) ? Number(args.hours) : 24;
  const docs = (parseJson(args.docs) || []) as Item[];
  if (!Array.isArray(docs) || docs.length > 60) throw new UserError('En çok 60 belge paylaşılabilir.');
  const clean = docs.map((d) => {
    requireOwnKey(args.familyId, d.key);
    return { key: d.key, name: String(d.name || 'Belge').slice(0, 120), cat: String(d.cat || '').slice(0, 40), date: String(d.date || '').slice(0, 10), type: String(d.type || '').slice(0, 60) };
  });
  const summary = parseJson(args.summary);
  const token = randomBytes(18).toString('base64url');
  const pin = String(randomInt(0, 10000)).padStart(4, '0');
  const expiresAt = Date.now() + hours * 3600 * 1000;
  await ddb.send(
    new PutCommand({
      TableName: SHARE,
      Item: {
        token,
        familyId: args.familyId,
        data: JSON.stringify({ docs: clean, summary: summary || null, label: String(args.label || '').slice(0, 80) }),
        expiresAt,
        ttl: Math.floor(expiresAt / 1000) + 86400,
        pinHash: pinHash(token, pin),
        fails: 0,
        views: JSON.stringify([]),
        createdBy: id && id.sub,
        __typename: 'Share',
        createdAt: now(),
        updatedAt: now(),
      },
    }),
  );
  return { token, pin, expiresAt };
}
async function shareList(args: { familyId: string }, id: Identity) {
  await requireMember(args.familyId, id);
  return (await familyShares(args.familyId))
    .filter((s) => s.expiresAt > Date.now() - 7 * 86400 * 1000)
    .map((s) => {
      const d = parseJson(s.data) || {};
      const v = parseJson(s.views) || [];
      return { token: s.token, label: d.label || '', docs: (d.docs || []).length, summary: !!d.summary, expiresAt: s.expiresAt, views: v, locked: (s.fails || 0) >= 5 };
    })
    .sort((a, b) => b.expiresAt - a.expiresAt);
}
async function shareRevoke(args: { familyId: string; token: string }, id: Identity) {
  await requireMember(args.familyId, id);
  const r = await ddb.send(new GetCommand({ TableName: SHARE, Key: { token: args.token } }));
  if (!r.Item || r.Item.familyId !== args.familyId) throw new UserError('Paylaşım bulunamadı.');
  await ddb.send(new DeleteCommand({ TableName: SHARE, Key: { token: args.token } }));
  return { ok: true };
}
async function shareOpen(args: { token: string; pin: string }) {
  const bad = async (m: string): Promise<never> => {
    await new Promise((r) => setTimeout(r, 700));
    throw new UserError(m);
  };
  const token = String(args.token || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (token.length < 20) return bad('Bağlantı geçersiz.');
  const r = await ddb.send(new GetCommand({ TableName: SHARE, Key: { token } }));
  const sh = r.Item;
  if (!sh || sh.expiresAt < Date.now()) return bad('Bu paylaşımın süresi dolmuş ya da aile tarafından kapatılmış.');
  if ((sh.fails || 0) >= 5) return bad('Çok fazla hatalı PIN girildi; paylaşım kilitlendi. Aileden yeni bağlantı isteyin.');
  const want = Buffer.from(String(sh.pinHash || ''), 'hex');
  const got = Buffer.from(pinHash(token, String(args.pin || '').replace(/\D/g, '')), 'hex');
  if (want.length !== got.length || !timingSafeEqual(want, got)) {
    await ddb.send(new UpdateCommand({ TableName: SHARE, Key: { token }, UpdateExpression: 'SET fails = if_not_exists(fails, :z) + :one', ExpressionAttributeValues: { ':z': 0, ':one': 1 } }));
    return bad('PIN hatalı.');
  }
  const d = parseJson(sh.data) || {};
  const views = (parseJson(sh.views) || []) as number[];
  views.push(Date.now());
  await ddb.send(new UpdateCommand({ TableName: SHARE, Key: { token }, UpdateExpression: 'SET #v = :v, fails = :z', ExpressionAttributeNames: { '#v': 'views' }, ExpressionAttributeValues: { ':v': JSON.stringify(views.slice(-50)), ':z': 0 } }));
  const docs = [];
  for (const doc of d.docs || []) {
    if (!String(doc.key || '').startsWith(prefixOf(sh.familyId))) continue;
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: doc.key }), { expiresIn: 900 });
    docs.push({ name: doc.name, cat: doc.cat, date: doc.date, type: doc.type, url });
  }
  return { label: d.label || '', summary: d.summary || null, docs, expiresAt: sh.expiresAt };
}

export const handler = async (event: any) => {
  const field: string = (event.info && event.info.fieldName) || event.fieldName;
  const args = event.arguments || {};
  const id: Identity = event.identity;
  try {
    switch (field) {
      case 'startPairing':
        return await startPairing(args, id);
      case 'claimPairing':
        return await claimPairing(args);
      case 'joinFamily':
        return await joinFamily(args, id);
      case 'removeDevice':
        return await removeDevice(args, id);
      case 'deleteFamily':
        return await deleteFamily(args, id);
      case 'healthDocUpload':
        return await healthDocUpload(args, id);
      case 'healthDocUrl':
        return await healthDocUrl(args, id);
      case 'healthDocDelete':
        return await healthDocDelete(args, id);
      case 'shareCreate':
        return await shareCreate(args, id);
      case 'shareList':
        return await shareList(args, id);
      case 'shareRevoke':
        return await shareRevoke(args, id);
      case 'shareOpen':
        return await shareOpen(args);
      default:
        throw new UserError('Bilinmeyen işlem.');
    }
  } catch (e) {
    if (e instanceof UserError) throw e;
    console.error('family hata', field, (e as Error).name); // ayrıntı ve kişisel veri günlüğe yazılmaz
    throw new Error('İşlem şu an yapılamadı. Biraz sonra tekrar deneyin.');
  }
};
