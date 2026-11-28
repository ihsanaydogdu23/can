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

  // Doktor paylaşımları (süreli bağlantı + PIN) — yalnızca "family" fonksiyonu kullanır.
  Share: a
    .model({
      token: a.string().required(),
      familyId: a.id().required(),
      data: a.json(),
      expiresAt: a.integer().required(),
      pinHash: a.string(),
      fails: a.integer(),
      views: a.json(),
      createdBy: a.string(),
    })
    .identifier(['token'])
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

  // Ebeveyn çıkarma (yalnızca ebeveynler)
  removeParent: a
    .mutation()
    .arguments({ familyId: a.id().required(), owner: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  // Kullanıcı cihazında ayarlara erişim: ebeveyn telefonundan onay
  unlockRequest: a
    .mutation()
    .arguments({ familyId: a.id().required(), deviceName: a.string() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  unlockDecide: a
    .mutation()
    .arguments({ familyId: a.id().required(), code: a.string().required(), approve: a.boolean().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  unlockStatus: a
    .mutation()
    .arguments({ familyId: a.id().required(), code: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  removeDevice: a
    .mutation()
    .arguments({ familyId: a.id().required(), user: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  // ---- Sağlık kasası ----
  healthDocUpload: a
    .mutation()
    .arguments({ familyId: a.id().required(), name: a.string().required(), contentType: a.string().required(), size: a.integer().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  healthDocUrl: a
    .mutation()
    .arguments({ familyId: a.id().required(), key: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  healthDocDelete: a
    .mutation()
    .arguments({ familyId: a.id().required(), key: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  shareCreate: a
    .mutation()
    .arguments({ familyId: a.id().required(), docs: a.json().required(), summary: a.json(), hours: a.integer().required(), label: a.string() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  shareList: a
    .mutation()
    .arguments({ familyId: a.id().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  shareRevoke: a
    .mutation()
    .arguments({ familyId: a.id().required(), token: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.authenticated()]),

  // Doktor (oturumsuz): bağlantıdaki belirteç + PIN ile paylaşılan özet ve belgeleri açar.
  shareOpen: a
    .mutation()
    .arguments({ token: a.string().required(), pin: a.string().required() })
    .returns(a.json())
    .handler(a.handler.function(family))
    .authorization((allow) => [allow.guest()]),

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
