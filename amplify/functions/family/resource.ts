import { defineFunction } from '@aws-amplify/backend';

/** Aile işlemleri: eşleştirme kodu, tablet bağlama, cihaz çıkarma, aile verisini silme. */
export const family = defineFunction({
  name: 'family',
  entry: './handler.ts',
  timeoutSeconds: 30,
  runtime: 22,
  resourceGroupName: 'data',
});
