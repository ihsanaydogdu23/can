import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { family } from '../functions/family/resource';

/**
 * Can — aile verisi.
 * Her aile, bölüm bölüm saklanan "Doc" kayıtlarından oluşur (ör. contacts, routine, meds, notifs).
 * Anahtar: familyId + key. Erişim: yalnızca kaydın "members" listesindeki aile üyeleri
 * (ebeveyn hesapları ve eşleştirilmiş cihazlar). Fotoğraflar "m:<hash>" anahtarlı ayrı kayıtlardır.
 */
const schema = a.schema({
  Doc: a
    .model({
      familyId: a.id().required(),
      key: a.string().required(),
      data: a.json(),
      by: a.string(), // yazan cihazın kimliği (kendi yankısını yok saymak için)
      members: a.string().array(),
    })
    .identifier(['familyId', 'key'])
    .authorization((allow) => [allow.ownersDefinedIn('members')]),

  // Ebeveynin hangi aileye ait olduğu (yeni bir telefonda giriş yapınca aileyi bulmak için).
  MyFamily: a
    .model({
      familyId: a.id().required(),
      name: a.string(),
    })
    .authorization((allow) => [allow.owner()]),

  // Tablet eşleştirme kodları — yalnızca "family" fonksiyonu kullanır (istemci erişemez).
  Pairing: a
    .model({
      code: a.string().required(),
      familyId: a.id().required(),
      expiresAt: a.integer().required(),
      createdBy: a.string(),
    })
    .identifier(['code'])
    .authorization((allow) => [allow.group('CanSystem')]),

  startPairing: a
    .mutation()
    .arguments({ familyId: a.id().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  claimPairing: a
    .mutation()
    .arguments({ code: a.string().required(), deviceName: a.string() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.guest()]),

  // İkinci ebeveyn (ör. anne) kendi e-posta hesabıyla, kodla aileye katılır.
  joinFamily: a
    .mutation()
    .arguments({ code: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  removeDevice: a
    .mutation()
    .arguments({ familyId: a.id().required(), user: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  deleteFamily: a
    .mutation()
    .arguments({ familyId: a.id().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
  },
});
