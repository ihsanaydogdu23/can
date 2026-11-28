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
import { randomBytes, randomInt, randomUUID } from 'node:crypto';

/**
 * Can — aile işlemleri (AppSync özel mutation'ları).
 *  startPairing(familyId)        → ebeveyn 10 dakikalık tablet kodu üretir
 *  claimPairing(code, deviceName) → tablet (oturumsuz) kodla aileye katılır; ona özel cihaz hesabı açılır
 *  joinFamily(code)               → ikinci ebeveyn kendi hesabıyla kodla aileye katılır
 *  removeDevice(familyId, user)   → cihazı aileden çıkarır ve hesabını siler
 *  deleteFamily(familyId)         → ailenin tüm verisini ve cihaz hesaplarını siler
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
      default:
        throw new UserError('Bilinmeyen işlem.');
    }
  } catch (e) {
    if (e instanceof UserError) throw e;
    console.error('family hata', field, (e as Error).name); // ayrıntı ve kişisel veri günlüğe yazılmaz
    throw new Error('İşlem şu an yapılamadı. Biraz sonra tekrar deneyin.');
  }
};
