# Değişiklik Günlüğü (Changelog)

Bu dosya **light TV** (Samsung Tizen 3.0) projesindeki tüm önemli sürümleri belgeler.

---

## [1.3.0] - 2026-12-06

### Eklenenler
- **Ayarlardan Seçilebilir Tamponlama Türleri**: Ayarlar sekmesine eklenen **Canlı Yayın Tamponlama Türü** seçeneğiyle 4 farklı mod eklendi:
  - `DENGELİ (4/6sn)`: 4 sn açılış / 6 sn devam tamponu; 45 sn içinde 3+ takılma olursa otomatik 6/10 sn kararlı tampona yükselir.
  - `HIZLI (2/3sn)`: En hızlı kanal geçişi ve düşük gecikme.
  - `KARARLI (6/10sn)`: Dalgalı yayınlar için yüksek tampon ve 20 sn zaman aşımı.
  - `TV VARSAYILANI`: Tizen AVPlay doğal tampon yönetimi.
- **Nuvio Kitaplığıyla Çift Yönlü Favori Senkronizasyonu**:
  - Favoriye eklenen/çıkarılan kanallar oturum açıkken `sync_push_library_items` ve `sync_delete_library_items` ile Nuvio hesabının kitaplığına artımlı olarak işlenir (mevcut film ve dizi kayıtları korunur).
  - Açılışta ve manuel senkronizasyonda `sync_pull_library` (ve `library_items` yedeği) üzerinden Nuvio kitaplığındaki TV öğeleri yerel favorilere yansıtılır.
- **Yerel Türkçe `Outfit` Yazı Tipi**: Tizen 3.0 Chromium 47 uyumlu 10 adet statik `.woff2` font dosyası (`400`–`800`, `latin` + `latin-ext`) paket içine eklendi.
- **GitHub Sosyal Paylaşım Görseli**: `.github/social-preview.png` (`1280x640`) eklendi.

### Değiştirilenler
- **Yeniden Markalama ve Kimlik Güncellemesi**: Uygulama adı **light TV**, Tizen paket kimliği `lighttv001.LightTV` (`http://lighttv.app/LightTV`) ve `.wgt` paket çıktısı `dist/LightTV-Tizen3.wgt` olarak güncellendi.
- **Yeni Logo ve 16:9 TV Ana Ekran İkonu**: Uygulama logosu yeni `light tv` görseliyle değiştirildi. Samsung Tizen 3.0 Smart Hub kutucuklarında yatay uzamayı önlemek için `icon.png`, `icon-feather.png` ve `assets/icon.svg` dosyaları `512x288` (`16:9`) boyutuna getirildi; açılış ve başlıklar için `assets/logo-hero.png` ve `assets/logo-wordmark.png` üretildi.
- **Siyah & Platin Arayüz Yenilemesi**: Tüm ekranlar, OSD, kanal çekmecesi, arama, hızlı erişim ve Nuvio merkezi koyu siyah, grafit ve metalik gümüş/beyaz odak temasına uyarlandı.
- **Eksiksiz Türkçe Metinler**: Menü, ayar, bildirim, hata mesajları, sanal klavye ve demo kanallardaki (`Kültür & Sanat`, `TRT Çocuk HD`, `TRT Spor Yıldız`) tüm metinler gerçek Türkçe karakterlerle güncellendi.

---

## [1.2.0] - 2026-12-06

### Düzeltilenler
- Tizen 3.0 `AVPlay` canlı yayın tamponlama kararlılığı iyileştirildi: 4/6 sn temel tampon, 6/10 sn otomatik yükseltme ve 15 sn tampon zaman aşımı eklendi.
- Tizen 3.0 ABR takılma döngüsüne neden olan `STARTBITRATE=LOWEST` ayarı kaldırıldı.
- Oturum belirteci (`playToken`) koruması ile hazırlık, arabellek ve donuk kare izleyicileri (watchdogs) eklendi.
- `oncurrentplaytime` içindeki senkron `avplay.getDuration()` çağrısı kaldırılarak arayüz akıcılığı artırıldı.

---

## [1.1.0] - 2026-11-25

### İyileştirilenler
- Nuvio eklenti çözümlemede ilk geçerli akış gelir gelmez oynatmayı başlatan (`onFirstStream`) yapı eklendi.
- Kanal geçiş (zapping) gecikmesi ve donanım dekoder serbest bırakma zamanlaması hızlandırıldı.

---

## [1.0.0] - 2026-11-24

### İlk Sürüm
- Samsung Tizen 3.0 için saf ES5 + `AVPlay` canlı TV & IPTV oynatıcı altyapısı.
- Nuvio QR kod girişi, e-posta girişi, self-host `.well-known/nuvio` keşfi ve bulut eklenti senkronizasyonu.
- M3U/M3U8, XMLTV EPG, Xtream Codes ve çoklu yayın (multi-stream) desteği.
- Sanal kaydırmalı kanal çekmecesi, hızlı erişim çubuğu, Türkçe uyumlu anlık arama ve kumanda kısayolları.
