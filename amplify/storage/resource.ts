import { defineStorage } from '@aws-amplify/backend';

/**
 * Can — sağlık kasası belgeleri (raporlar, epikrizler, tahliller, görüntüler, resmî belgeler).
 * Kova kapalıdır: istemciler doğrudan erişemez. Yükleme/görüntüleme yalnızca "family" fonksiyonunun
 * aile üyeliğini kontrol ettikten sonra ürettiği kısa süreli imzalı bağlantılarla yapılır.
 * Yol: aile/<familyId>/<belgeId>
 */
export const storage = defineStorage({
  name: 'canSaglikBelgeleri',
});
