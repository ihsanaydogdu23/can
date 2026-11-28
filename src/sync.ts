/**
 * Can — aile eşitleme modülü (tarayıcı).
 * index.html'deki uygulama bu modülü window.CanSync üzerinden kullanır.
 * - Ebeveyn: e-posta + şifre ile giriş, aile oluşturma, tablet/ebeveyn eşleştirme kodu.
 * - Tablet: kodla bağlanır (kendisine özel cihaz hesabı açılır).
 * - Veri: her bölüm (contacts, routine, meds…) ayrı bir "Doc" kaydı; fotoğraflar "m:<hash>" kayıtları.
 * - Anlık: AppSync abonelikleriyle diğer cihazın değişiklikleri birkaç saniyede gelir.
 */
import { Amplify } from 'aws-amplify';
import {
  signUp,
  confirmSignUp,
  resendSignUpCode,
  signIn,
  signOut,
  getCurrentUser,
  resetPassword,
  confirmResetPassword,
  deleteUser,
} from 'aws-amplify/auth';
import { generateClient } from 'aws-amplify/data';
import outputs from '../amplify_outputs.json';

Amplify.configure(outputs as any);
const client: any = generateClient();

type Role = 'parent' | 'device';
type Cfg = { deviceId: string; familyId?: string; role?: Role; email?: string; name?: string; members?: string[] };
type Listener = (...a: any[]) => void;

const LS = 'can-sync';
const MLS = 'can-media';
let cfg: Cfg = loadCfg();
let status: 'off' | 'connecting' | 'online' | 'offline' | 'error' = 'off';
const listeners: Record<string, Listener[]> = {};
const known = new Set<string>(); // sunucuda var olan anahtarlar
const seen: Record<string, string> = {}; // anahtar → bildiğimiz son updatedAt (kaçan değişiklikleri yakalamak için)
let recTimer: any = null;
let recBusy = false;
let closing = false; // aile silinirken/çıkış yapılırken yeni yazma yapılmaz
const raw: Record<string, any> = {}; // son alınan ham değerler (fotoğraf bekleyenler için)
let media: Record<string, string> = loadMedia();
let subs: any[] = [];

function loadCfg(): Cfg {
  try {
    const c = JSON.parse(localStorage.getItem(LS) || 'null');
    if (c && c.deviceId) return c;
  } catch {}
  return { deviceId: (crypto as any).randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random() };
}
function saveCfg() {
  try {
    localStorage.setItem(LS, JSON.stringify(cfg));
  } catch {}
}
function loadMedia(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(MLS) || '{}') || {};
  } catch {
    return {};
  }
}
function saveMedia() {
  try {
    localStorage.setItem(MLS, JSON.stringify(media));
  } catch {
    /* depolama dolu: fotoğraflar yalnızca bellekte kalır */
  }
}
function emit(ev: string, ...a: any[]) {
  (listeners[ev] || []).forEach((f) => {
    try {
      f(...a);
    } catch (e) {
      console.error(e);
    }
  });
}
function setStatus(s: typeof status) {
  status = s;
  emit('status', s);
}

/* ---------- Türkçe hata mesajları ---------- */
function trError(e: any): Error {
  const n = (e && (e.name || (e.errors && e.errors[0] && e.errors[0].errorType))) || '';
  const m = (e && (e.message || (e.errors && e.errors[0] && e.errors[0].message))) || '';
  const map: Record<string, string> = {
    UsernameExistsException: 'Bu e-posta ile zaten bir hesap var. Giriş yapmayı deneyin.',
    NotAuthorizedException: 'E-posta ya da şifre hatalı.',
    UserNotFoundException: 'Bu e-posta ile kayıtlı hesap bulunamadı.',
    CodeMismatchException: 'Doğrulama kodu hatalı.',
    ExpiredCodeException: 'Kodun süresi dolmuş. Yeni kod isteyin.',
    InvalidPasswordException: 'Şifre en az 8 karakter olmalı ve harf ile rakam içermeli.',
    InvalidParameterException: 'Bilgileri kontrol edin (e-posta biçimi, şifre).',
    LimitExceededException: 'Çok fazla deneme yapıldı. Biraz bekleyip tekrar deneyin.',
    TooManyRequestsException: 'Çok fazla deneme yapıldı. Biraz bekleyip tekrar deneyin.',
    NetworkError: 'İnternet bağlantısı yok.',
  };
  if (map[n]) return new Error(map[n]);
  if (/network|fetch/i.test(m)) return new Error('İnternet bağlantısı yok.');
  return new Error(m && /[ğüşıöçĞÜŞİÖÇ]/.test(m) ? m : 'İşlem yapılamadı. Biraz sonra tekrar deneyin.');
}
function check(r: any) {
  if (r && r.errors && r.errors.length) throw trError(r);
  return r && r.data;
}

/* ---------- Fotoğraflar: büyük resimleri ayrı kayıtlara ayır ---------- */
function hash(s: string): string {
  let h1 = 0x811c9dc5,
    h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822519);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + s.length.toString(36);
}
function pack(v: any, out: string[]): any {
  if (typeof v === 'string') {
    if (v.startsWith('data:image/') && v.length > 400) {
      const h = hash(v);
      if (!media[h]) {
        media[h] = v;
        saveMedia();
      }
      out.push(h);
      return 'media:' + h;
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => pack(x, out));
  if (v && typeof v === 'object') {
    const o: any = {};
    for (const k of Object.keys(v)) o[k] = pack(v[k], out);
    return o;
  }
  return v;
}
function unpack(v: any, missing: string[]): any {
  if (typeof v === 'string') {
    if (v.startsWith('media:')) {
      const h = v.slice(6);
      if (media[h]) return media[h];
      missing.push(h);
      return '';
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => unpack(x, missing));
  if (v && typeof v === 'object') {
    const o: any = {};
    for (const k of Object.keys(v)) o[k] = unpack(v[k], missing);
    return o;
  }
  return v;
}
function parse(d: any) {
  if (typeof d === 'string') {
    try {
      return JSON.parse(d);
    } catch {
      return null;
    }
  }
  return d;
}

/* ---------- Doc işlemleri ---------- */
/** Güncel üye listesi (tablet/ebeveyn eklenince sunucuda değişir; yeni kayıtlar bu listeyle açılır). */
async function refreshMembers(): Promise<boolean> {
  try {
    const r = await client.models.Doc.get({ familyId: cfg.familyId, key: '_family' });
    if (r.data && r.data.members && r.data.members.length) {
      cfg.members = r.data.members;
      saveCfg();
      return true;
    }
  } catch {}
  return false; // aile silinmiş ya da bu cihaz artık üye değil
}
async function writeDoc(key: string, value: any) {
  if (!cfg.familyId) return;
  const input = { familyId: cfg.familyId, key, data: JSON.stringify(value), by: cfg.deviceId };
  const mark = (r: any) => {
    if (r && r.data && r.data.updatedAt) seen[key] = r.data.updatedAt;
  };
  if (known.has(key)) {
    const r = await client.models.Doc.update(input);
    if (!r.errors) return mark(r);
    // kayıt silinmiş olabilir → oluşturmayı dene
  }
  if (!(await refreshMembers())) {
    // Aile silinmiş ya da bu cihaz aileden çıkarılmış: yeni kayıt açma.
    throw new Error('Bu cihaz artık aileye bağlı değil.');
  }
  if (!cfg.role || closing) return;
  const r2 = await client.models.Doc.create({ ...input, members: cfg.members });
  if (r2.errors) {
    // başka cihaz aynı anda oluşturmuş olabilir → güncelle
    const r3 = await client.models.Doc.update(input);
    check(r3);
    mark(r3);
  } else mark(r2);
  known.add(key);
}
async function pushMedia(hashes: string[]) {
  for (const h of hashes) {
    const k = 'm:' + h;
    if (known.has(k) || !media[h]) continue;
    await writeDoc(k, { d: media[h] });
  }
}
function deliver(key: string, value: any) {
  raw[key] = value;
  const missing: string[] = [];
  const v = unpack(value, missing);
  emit('doc', key, v, missing.length > 0);
  if (missing.length) fetchMedia(missing);
}
async function fetchMedia(hashes: string[]) {
  let got = false;
  for (const h of Array.from(new Set(hashes))) {
    if (media[h]) continue;
    try {
      const r = await client.models.Doc.get({ familyId: cfg.familyId, key: 'm:' + h });
      const d = r.data && parse(r.data.data);
      if (d && d.d) {
        media[h] = d.d;
        known.add('m:' + h);
        got = true;
      }
    } catch {}
  }
  if (got) {
    saveMedia();
    refreshMediaUsers();
  }
}
function refreshMediaUsers() {
  for (const k of Object.keys(raw)) {
    if (JSON.stringify(raw[k]).includes('media:')) deliver(k, raw[k]);
  }
}
function onRemote(item: any) {
  if (!item || item.familyId !== cfg.familyId) return;
  known.add(item.key);
  if (item.updatedAt) {
    if (seen[item.key] && item.updatedAt <= seen[item.key]) return; // zaten işlendi
    seen[item.key] = item.updatedAt;
  }
  const d = parse(item.data);
  if (item.key.startsWith('m:')) {
    if (d && d.d && !media[item.key.slice(2)]) {
      media[item.key.slice(2)] = d.d;
      saveMedia();
      refreshMediaUsers();
    }
    return;
  }
  if (item.key === '_family') {
    if (item.members) cfg.members = item.members;
    if (d && d.name) cfg.name = d.name;
    saveCfg();
    emit('family', d || {});
    return;
  }
  if (item.by === cfg.deviceId) return; // kendi yazdığımızın yankısı
  deliver(item.key, d);
}

async function listAll(): Promise<any[]> {
  const items: any[] = [];
  let nextToken: string | null | undefined;
  do {
    const r = await client.models.Doc.list({ familyId: cfg.familyId, limit: 500, nextToken });
    check(r);
    items.push(...(r.data || []));
    nextToken = r.nextToken;
  } while (nextToken);
  return items;
}

function unsubscribe() {
  clearInterval(recTimer);
  subs.forEach((s) => {
    try {
      s.unsubscribe();
    } catch {}
  });
  subs = [];
}
function subscribe() {
  unsubscribe();
  const filter = { familyId: { eq: cfg.familyId } };
  const on = (obs: any) =>
    subs.push(
      obs.subscribe({
        next: (it: any) => {
          setStatus('online');
          onRemote(it);
        },
        error: () => {
          setStatus('offline');
          setTimeout(() => cfg.familyId && subscribe(), 5000);
        },
      }),
    );
  on(client.models.Doc.onCreate({ filter }));
  on(client.models.Doc.onUpdate({ filter }));
  // Abonelik kurulurken kaçmış olabilecek değişiklikleri yakala; sonra düzenli uzlaştır.
  setTimeout(reconcile, 3000);
  clearInterval(recTimer);
  recTimer = setInterval(() => {
    if (document.visibilityState === 'visible') reconcile();
  }, 15000);
}

/** Hafif uzlaştırma: yalnızca anahtar + updatedAt çekilir; değişen kayıtlar tek tek alınır. */
async function reconcile() {
  if (!cfg.familyId || !cfg.role || recBusy) return;
  recBusy = true;
  try {
    const metas: any[] = [];
    let nextToken: string | null | undefined;
    do {
      const r = await client.models.Doc.list({
        familyId: cfg.familyId,
        limit: 500,
        nextToken,
        selectionSet: ['familyId', 'key', 'updatedAt', 'by'],
      });
      check(r);
      metas.push(...(r.data || []));
      nextToken = r.nextToken;
    } while (nextToken);
    for (const m of metas) {
      known.add(m.key);
      if (seen[m.key] && m.updatedAt <= seen[m.key]) continue;
      if (m.key.startsWith('m:') && media[m.key.slice(2)]) {
        seen[m.key] = m.updatedAt;
        continue;
      }
      const r = await client.models.Doc.get({ familyId: cfg.familyId, key: m.key });
      if (r.data) onRemote(r.data);
    }
    if (status !== 'online') setStatus('online');
  } catch {
    setStatus(navigator.onLine ? 'error' : 'offline');
  } finally {
    recBusy = false;
  }
}

/** Tüm aile verisini çeker; { key: değer } döndürür (fotoğraflar çözülmüş). */
async function pull(): Promise<Record<string, any>> {
  setStatus('connecting');
  const items = await listAll();
  for (const it of items) {
    known.add(it.key);
    if (it.updatedAt) seen[it.key] = it.updatedAt;
    if (it.key.startsWith('m:')) {
      const d = parse(it.data);
      if (d && d.d) media[it.key.slice(2)] = d.d;
    }
  }
  saveMedia();
  const out: Record<string, any> = {};
  for (const it of items) {
    if (it.key.startsWith('m:')) continue;
    const d = parse(it.data);
    if (it.key === '_family') {
      cfg.members = it.members || cfg.members;
      cfg.name = (d && d.name) || cfg.name;
      saveCfg();
      out._family = d || {};
      continue;
    }
    raw[it.key] = d;
    out[it.key] = unpack(d, []);
  }
  setStatus('online');
  return out;
}

async function connect(): Promise<Record<string, any> | null> {
  if (!cfg.familyId) return null;
  try {
    const data = await pull();
    subscribe();
    return data;
  } catch (e) {
    setStatus(navigator.onLine ? 'error' : 'offline');
    throw trError(e);
  }
}

async function currentUser() {
  try {
    return await getCurrentUser();
  } catch {
    return null;
  }
}

/* ---------- Dışa açık API ---------- */
const CanSync = {
  version: 1,
  region: (outputs as any).auth && (outputs as any).auth.aws_region,
  on(ev: string, f: Listener) {
    (listeners[ev] = listeners[ev] || []).push(f);
  },
  state() {
    return { ...cfg, status, signedIn: !!cfg.role };
  },

  /** Açılışta: oturum varsa bağlanır ve aile verisini döndürür. */
  async start() {
    const u = await currentUser();
    if (!u) {
      if (cfg.role) {
        delete cfg.role;
        saveCfg();
      }
      return null;
    }
    if (!cfg.familyId && cfg.role === 'parent') await CanSync.findFamily();
    return connect();
  },

  async signUp(email: string, password: string) {
    try {
      const r = await signUp({ username: email.trim(), password, options: { userAttributes: { email: email.trim() } } });
      return r.nextStep.signUpStep; // 'CONFIRM_SIGN_UP' | 'DONE'
    } catch (e) {
      throw trError(e);
    }
  },
  async confirm(email: string, code: string) {
    try {
      await confirmSignUp({ username: email.trim(), confirmationCode: code.trim() });
    } catch (e) {
      throw trError(e);
    }
  },
  async resend(email: string) {
    try {
      await resendSignUpCode({ username: email.trim() });
    } catch (e) {
      throw trError(e);
    }
  },
  async forgot(email: string) {
    try {
      await resetPassword({ username: email.trim() });
    } catch (e) {
      throw trError(e);
    }
  },
  async resetWithCode(email: string, code: string, password: string) {
    try {
      await confirmResetPassword({ username: email.trim(), confirmationCode: code.trim(), newPassword: password });
    } catch (e) {
      throw trError(e);
    }
  },

  /** Ebeveyn girişi. Dönen: 'DONE' | 'CONFIRM_SIGN_UP' | 'RESET_PASSWORD'. */
  async login(email: string, password: string) {
    try {
      if (await currentUser()) await signOut();
      const r = await signIn({ username: email.trim(), password });
      const step = r.nextStep.signInStep;
      if (step === 'CONFIRM_SIGN_UP') return 'CONFIRM_SIGN_UP';
      if (step === 'RESET_PASSWORD') return 'RESET_PASSWORD';
      if (step !== 'DONE') throw new Error('Bu giriş adımı desteklenmiyor: ' + step);
      cfg.role = 'parent';
      cfg.email = email.trim();
      delete cfg.familyId;
      saveCfg();
      await CanSync.findFamily();
      return 'DONE';
    } catch (e) {
      throw trError(e);
    }
  },

  /** Ebeveynin kayıtlı ailesini bulur (yeni telefonda giriş için). */
  async findFamily() {
    const r = await client.models.MyFamily.list({ limit: 10 });
    const f = (r.data || [])[0];
    if (f) {
      cfg.familyId = f.familyId;
      cfg.name = f.name || cfg.name;
      saveCfg();
    }
    return f ? f.familyId : null;
  },

  /** Yeni aile oluşturur; ardından uygulama tüm bölümleri push eder. */
  async createFamily(name: string) {
    const familyId = crypto.randomUUID();
    cfg.familyId = familyId;
    cfg.name = name || 'Ailem';
    const r = await client.models.Doc.create({
      familyId,
      key: '_family',
      data: JSON.stringify({ name: cfg.name, createdAt: Date.now(), devices: [] }),
      by: cfg.deviceId,
    });
    const d = check(r);
    cfg.members = (d && d.members) || [];
    known.add('_family');
    // kurucu ebeveyni ebeveyn listesine yaz (e-posta + sahip kimliği)
    try {
      await client.models.Doc.update({
        familyId,
        key: '_family',
        data: JSON.stringify({ name: cfg.name, createdAt: Date.now(), devices: [], parents: [{ owner: cfg.members[0] || '', email: cfg.email || '', at: Date.now(), founder: true }] }),
        by: cfg.deviceId,
      });
    } catch {}
    check(await client.models.MyFamily.create({ familyId, name: cfg.name }));
    cfg.role = 'parent';
    saveCfg();
    subscribe();
    setStatus('online');
    return familyId;
  },

  /** Bir bölümü gönderir (fotoğrafları ayırarak). */
  async push(key: string, value: any) {
    if (!cfg.familyId || !cfg.role || closing) return;
    const hashes: string[] = [];
    const packed = pack(value, hashes);
    try {
      await pushMedia(hashes);
      await writeDoc(key, packed);
      if (status !== 'online') setStatus('online');
    } catch (e) {
      setStatus(navigator.onLine ? 'error' : 'offline');
      throw trError(e);
    }
  },

  async family() {
    if (!cfg.familyId) return null;
    const r = await client.models.Doc.get({ familyId: cfg.familyId, key: '_family' });
    const d = r.data ? parse(r.data.data) : null;
    if (r.data && r.data.members) {
      cfg.members = r.data.members;
      saveCfg();
    }
    return d;
  },

  async startPairing() {
    const r = await client.mutations.startPairing({ familyId: cfg.familyId });
    return parse(check(r));
  },

  /** Tablet: kodla aileye bağlanır. */
  async claim(code: string, deviceName: string) {
    try {
      if (await currentUser()) await signOut();
      const r = await client.mutations.claimPairing({ code, deviceName }, { authMode: 'identityPool' });
      const res = parse(check(r));
      const s = await signIn({ username: res.email, password: res.password });
      if (s.nextStep.signInStep !== 'DONE') throw new Error('Tablet bağlanamadı.');
      cfg.role = 'device';
      cfg.familyId = res.familyId;
      delete cfg.email;
      saveCfg();
      return connect();
    } catch (e) {
      throw trError(e);
    }
  },

  /** İkinci ebeveyn: giriş yaptıktan sonra kodla aileye katılır. */
  async join(code: string) {
    const r = await client.mutations.joinFamily({ code });
    const res = parse(check(r));
    cfg.familyId = res.familyId;
    cfg.name = res.name;
    cfg.role = 'parent';
    saveCfg();
    return connect();
  },

  async removeParent(owner: string) {
    check(await client.mutations.removeParent({ familyId: cfg.familyId, owner }));
  },
  async unlockRequest(deviceName: string) {
    return parse(check(await client.mutations.unlockRequest({ familyId: cfg.familyId, deviceName })));
  },
  async unlockDecide(code: string, approve: boolean) {
    return parse(check(await client.mutations.unlockDecide({ familyId: cfg.familyId, code, approve })));
  },
  async unlockStatus(code: string) {
    return parse(check(await client.mutations.unlockStatus({ familyId: cfg.familyId, code })));
  },
  async me() {
    const u = await currentUser();
    return u ? { userId: u.userId, username: u.username } : null;
  },

  async removeDevice(user: string) {
    check(await client.mutations.removeDevice({ familyId: cfg.familyId, user }));
  },

  /** Ailenin bulut verisini tamamen siler; isterse ebeveyn hesabını da. */
  async deleteFamily(alsoAccount: boolean) {
    closing = true;
    unsubscribe();
    try {
      check(await client.mutations.deleteFamily({ familyId: cfg.familyId }));
    } catch (e) {
      closing = false;
      subscribe();
      throw e;
    }
    if (alsoAccount) {
      try {
        await deleteUser();
      } catch {}
    } else {
      try {
        await signOut();
      } catch {}
    }
    cfg = { deviceId: cfg.deviceId };
    saveCfg();
    known.clear();
    closing = false;
    setStatus('off');
  },

  reconcile,

  /* ---- Sağlık kasası ---- */
  /** Belgeyi doğrudan S3'e yükler (imzalı form); dönen anahtar kayıtta saklanır. */
  async healthUpload(file: File, onProgress?: (p: number) => void): Promise<string> {
    if (!cfg.familyId) throw new Error('Önce aile hesabı açın.');
    const type = file.type || 'application/octet-stream';
    const r = await client.mutations.healthDocUpload({ familyId: cfg.familyId, name: file.name, contentType: type, size: file.size });
    const res = parse(check(r));
    const fd = new FormData();
    Object.entries(res.fields || {}).forEach(([k, v]) => fd.append(k, String(v)));
    fd.append('file', file);
    await new Promise<void>((ok, bad) => {
      const x = new XMLHttpRequest();
      x.open('POST', res.url);
      x.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
      x.onload = () => (x.status >= 200 && x.status < 300 ? ok() : bad(new Error('Yükleme başarısız (' + x.status + ').')));
      x.onerror = () => bad(new Error('İnternet bağlantısı yok.'));
      x.send(fd);
    });
    return res.key;
  },
  async healthUrl(key: string): Promise<string> {
    return parse(check(await client.mutations.healthDocUrl({ familyId: cfg.familyId, key }))).url;
  },
  async healthDelete(key: string) {
    check(await client.mutations.healthDocDelete({ familyId: cfg.familyId, key }));
  },
  async shareCreate(docs: any[], summary: any, hours: number, label: string) {
    return parse(
      check(
        await client.mutations.shareCreate({
          familyId: cfg.familyId,
          docs: JSON.stringify(docs),
          summary: summary ? JSON.stringify(summary) : null,
          hours,
          label,
        }),
      ),
    );
  },
  async shareList() {
    return parse(check(await client.mutations.shareList({ familyId: cfg.familyId }))) || [];
  },
  async shareRevoke(token: string) {
    check(await client.mutations.shareRevoke({ familyId: cfg.familyId, token }));
  },

  async logout() {
    closing = true;
    unsubscribe();
    try {
      await signOut();
    } catch {}
    cfg = { deviceId: cfg.deviceId };
    saveCfg();
    known.clear();
    closing = false;
    setStatus('off');
  },
};

(window as any).CanSync = CanSync;
window.addEventListener('online', () => {
  if (cfg.familyId && cfg.role) connect().then((d) => d && emit('resync', d)).catch(() => {});
});
window.addEventListener('offline', () => cfg.role && setStatus('offline'));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') reconcile();
});
emit('ready');
window.dispatchEvent(new Event('cansync-ready'));
