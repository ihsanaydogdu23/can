# Can — Her can değerli

Her engel türüne uyum sağlayan, **ücretsiz**, **şeffaf** ve **rıza temelli** aile uygulaması (PWA).
Canlı: https://ihsanaydogdu23.github.io/can/

> Can kendini gizlemez; gizli izleme (stalkerware) özelliği yoktur. Bağlı tablet, bağlı olduğunu her zaman açıkça gösterir.

## Yapı

| Yol | Ne |
|---|---|
| `index.html` | Uygulamanın tamamı (tek dosya; çocuk ekranı + PIN'li ebeveyn paneli) |
| `sync.js` | Derlenmiş eşitleme modülü (`src/sync.ts` → esbuild). `window.CanSync` |
| `sw.js` | Service worker: çevrimdışı çalışma, bildirim gösterme |
| `amplify/` | AWS Amplify Gen2 backend (eu-north-1): Cognito, AppSync/DynamoDB, `family` Lambda'sı |

Ön yüz GitHub Pages'ten yayınlanır. Backend şimdilik Amplify sandbox yığınıdır (`canpilot`).

## Geliştirme

```bash
npm install            # node_modules OneDrive dışında tutulur (kısayol)
export AWS_PROFILE=ihsanaydogdu AWS_REGION=eu-north-1
npm run sandbox        # backend'i kurar/günceller, amplify_outputs.json üretir
npm run build:sync     # src/sync.ts → sync.js (amplify_outputs.json gömülür)
```

`amplify_outputs.json` depoya girmez. İçindeki istemci yapılandırması (kullanıcı havuzu, API adresi) zaten herkese açık olan `sync.js` içinde yer alır; gizli bilgi içermez.

## Veri modeli

- `Doc` (`familyId` + `key`): ailenin her bölümü ayrı kayıt; fotoğraflar `m:<hash>`. Erişim yalnızca kaydın `members` listesindekilere.
- `MyFamily`: ebeveynin ailesi (yeni cihazda giriş için).
- `Pairing`: 10 dakikalık, tek kullanımlık tablet/ebeveyn kodları (istemci erişemez; TTL ile silinir).

Ayrıntılı tasarım ve kararlar: özel `aile-platform` deposu, `docs/09-faz-c.md`.
