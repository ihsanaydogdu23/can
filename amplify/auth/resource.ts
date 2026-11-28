import { defineAuth } from '@aws-amplify/backend';

/**
 * Can — kimlik doğrulama.
 * Ebeveynler e-posta + şifre ile kaydolur (doğrulama kodu e-postayla, Türkçe).
 * Tabletler eşleştirme koduyla "family" fonksiyonunun açtığı cihaz hesaplarıyla bağlanır.
 */
export const auth = defineAuth({
  loginWith: {
    email: {
      verificationEmailStyle: 'CODE',
      verificationEmailSubject: 'Can doğrulama kodunuz',
      verificationEmailBody: (createCode) =>
        `Merhaba,<br><br>Can aile hesabınızı doğrulamak için kodunuz: <b>${createCode()}</b><br><br>Bu isteği siz yapmadıysanız bu e-postayı yok sayabilirsiniz.<br><br>Can — Her can değerli.`,
    },
  },
});
