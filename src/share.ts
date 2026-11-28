/**
 * Can — doktor paylaşım sayfası modülü (paylas.html).
 * Oturumsuz (IAM misafir) çağrı: belirteç + PIN → özet ve kısa süreli belge bağlantıları.
 */
import { Amplify } from 'aws-amplify';
import { generateClient } from 'aws-amplify/data';
import outputs from '../amplify_outputs.json';

Amplify.configure(outputs as any);
const client: any = generateClient();

(window as any).CanShare = {
  async open(token: string, pin: string) {
    const r = await client.mutations.shareOpen({ token, pin }, { authMode: 'identityPool' });
    if (r.errors && r.errors.length) {
      const m = r.errors[0].message || '';
      throw new Error(/[ğüşıöçĞÜŞİÖÇ]/.test(m) ? m : 'Paylaşım açılamadı. Bağlantıyı ve PIN’i kontrol edin.');
    }
    return typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
  },
};
window.dispatchEvent(new Event('canshare-ready'));
