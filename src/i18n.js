import { useEffect, useState } from 'react';

export const LANGS = [
  { code: 'en', label: 'EN', name: 'English' },
  { code: 'tr', label: 'TR', name: 'Türkçe' },
  { code: 'es', label: 'ES', name: 'Español' },
  { code: 'fr', label: 'FR', name: 'Français' },
  { code: 'de', label: 'DE', name: 'Deutsch' },
];
const KEY = 'hpm-lang';
const COUNTRY_LANG = { TR:'tr', ES:'es', MX:'es', AR:'es', CO:'es', CL:'es', PE:'es', FR:'fr', BE:'fr', DE:'de', AT:'de', CH:'de' };
export function savedLang() {
  try { const v = localStorage.getItem(KEY); return LANGS.some((l) => l.code === v) ? v : null; } catch { return null; }
}
export function browserLang() {
  for (const tag of (navigator.languages?.length ? navigator.languages : [navigator.language || ''])) {
    const code = String(tag).slice(0, 2).toLowerCase();
    if (LANGS.some((l) => l.code === code)) return code;
  }
  return null;
}
// Priority: saved choice > device/browser language > IP country > English.
export function detectLang() { return savedLang() || browserLang() || 'en'; }
let geoPromise = null;
export function geoLang() {
  if (!geoPromise) geoPromise = fetch('/api/geo').then((r) => r.json()).then((d) => COUNTRY_LANG[d?.country] || null).catch(() => null);
  return geoPromise;
}
export function setLang(code) {
  try { localStorage.setItem(KEY, code); } catch {}
  document.documentElement.lang = code;
  window.dispatchEvent(new CustomEvent('hpm-lang', { detail: code }));
}
export function useI18n() {
  const [lang, setLangState] = useState(detectLang);
  useEffect(() => {
    // No saved/browser match: fall back to IP country (not saved, selector overrides).
    if (!savedLang() && !browserLang()) geoLang().then((g) => { if (g && !savedLang()) { document.documentElement.lang = g; window.dispatchEvent(new CustomEvent('hpm-lang', { detail: g })); } });
    document.documentElement.lang = lang;
    const on = (e) => setLangState(e.detail);
    window.addEventListener('hpm-lang', on);
    return () => window.removeEventListener('hpm-lang', on);
  }, []);
  const t = (key, vars) => {
    let s = (STRINGS[lang] && STRINGS[lang][key]) || STRINGS.en[key] || key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, v);
    return s;
  };
  return { lang, t, setLang };
}

const STRINGS = {
en: {
  how:'How it works',styles:'Styles',pricing:'Pricing',faq:'FAQ',home:'Home',my:'My creations',login:'Log in',logout:'Log out',support:'Support',create:'Create',language:'Language',
  eyebrow:'8 AI headshots · $20 · No studio',heroTitle:'Professional headshots without a studio.',heroSub:"The AI headshot generator for people who'd rather be working.",
  heroBody:'Upload a few selfies from home and get 8 studio-quality headshots for LinkedIn, your company page, or your next big role.',
  check1:'✓ Ready in about 30 minutes',check2:'✓ 8 headshots for $20 — no subscription',check3:'✓ Multiple styles & backgrounds',startNow:'Start now',seePricing:'See pricing',
  step1t:'Upload 3–12 selfies',step1:'Clear, recent photos of just you. Different angles and expressions help.',step2t:'Pick your look',step2:'Choose a style, background, and outfit — corporate to creative.',
  step3t:'Pay $20 once',step3:'Secure checkout with Stripe. No subscription, no surprise renewals.',step4t:'Close the tab, come back later',step4:'After checkout you can close your browser — generation takes 15–30 minutes on our servers. Your 8 headshots appear in My creations, and we\'ll email you when they\'re ready.',
  stylesTitle:'Styles for everyone',stylesNote:'Tap a style to select it. Portraits below are AI examples of fictional people — your headshots are generated from your own selfies.',aiExample:'AI example',selected:'Selected ✓',
  corporate:'Corporate',corporateD:'Classic, boardroom-ready',creative:'Creative',creativeD:'Relaxed, modern, expressive',linkedinD:'Clean profile-photo look',executive:'Executive',executiveD:'Premium, confident, formal',
  createTitle:'Create your headshots',dropTitle:'Drop your selfies here, or click to browse',dropNote:'3–12 photos · JPG, PNG or WebP · just you, face visible, good light',
  uploaded:'{n} / 12 uploaded',readyCheck:' — ready ✓',addMore:' — add {n} more',removePhoto:'Remove photo',
  modeQ:'How should we generate?',lora:'LoRA training',loraBadge:'New poses',loraD:'Trains a mini model on your selfies (~15–25 min). New poses and outfits — identity is learned, so it can drift.',
  faceTower:'Face + Head tower',faceBadge:'Face preserved · prototype',faceD:'Keeps your face/head from a selfie and generates only clothes + background. Faster, face stays yours — pose and expression come from your selfie, blending may show.',
  style:'Style',background:'Background',outfit:'Outfit',presentAs:'I present as *',select:'Select…',man:'Man',woman:'Woman',nonbinary:'Non-binary',
  restored:'✓ Your {n} photos are restored — no need to upload again.',loginNote:'Log in to create your headshots — your creations are saved to your account.',loginNotePhotos:' Your selected photos are saved on this device and will be here after login — no re-upload.',
  createAccount:'Create account',creating:'Creating order…',creatingOrder:'Creating your order…',uploading:'Uploading {n} selfies…',checkout:'Starting checkout…',continueCheckout:'Continue to checkout — $20',loginContinue:'Log in to continue',
  dontClose:"⚠️ Don't close this tab while uploading!",dontCloseNote:'Hang tight — once checkout finishes, you can close it.',privacyNote:"We don't sell your images. We don't store your selfies — they're deleted after generation. Your headshots stay in your account until you delete them.",agreePre:"I am 18 or older and I agree to the ",agreeTerms:"Terms of Service",agreeMid:" and ",agreePrivacy:"Privacy Policy",agreePost:", including selfie deletion after generation.",errLegal:"Please check the box to agree to the Terms and Privacy Policy first.",deleteCreation:"Delete creation",confirmDelete:"Delete this creation and its headshots permanently? This cannot be undone.",failedPolicy:"Generation failed. Your selfies were deleted for privacy, so we cannot replay or regenerate this order. Create a support ticket, request a refund, or start a new order and re-upload.",createTicket:"Create ticket",requestRefund:"Request refund",refundRequested:"Refund requested — we will refund your original payment method if you paid.",newOrder:"New order (re-upload)",
  errMin:'Please upload at least 3 selfies (3–12 works best).',errPresent:'Please select how you present — Man, Woman, or Non-binary — so your headshots look like you.',
  pricingTitle:'Simple pricing',oneTime:' one-time',price1:'✓ Pack of 8 professional AI headshots',price2:'✓ Your chosen style, background & outfit',price3:'✓ High-resolution downloads',price4:'✓ No subscription, ever',getMine:'Get my headshots',
  faq1q:'What photos should I upload?',faq1:'3–12 clear, recent selfies of only you, with your face fully visible in good light. Avoid sunglasses, hats, heavy filters, and group photos.',
  faq2q:'How long does it take? Can I close the tab?',faq2:"Don't close the tab while your selfies are uploading. After checkout, yes — close it. Generation runs on our servers and usually takes 15–30 minutes; your headshots will appear in My creations and we'll email you when they're ready.",
  faq3q:'Is it really just $20?',faq3:'Yes — 8 headshots, one $20 payment, no subscription or auto-renewal.',faq4q:'What happens to my photos?',faq4:"We don't sell your images. Selfies are used only to generate your headshots and are deleted from our storage when generation finishes or fails — so a failed order cannot be replayed; you'd re-upload for a new order, or request a refund. Generated headshots stay in your account until you delete the creation.",
  footerTag:'Professional headshots, minus the studio.',createHeadshots:'Create headshots',privacy:'Privacy',terms:'Terms',admin:'Admin',footerNote:'AI-generated images may not be a perfect likeness. Keep your order link private — it is your access key to your gallery.',
  backHome:'← Back to home',loading:'Loading…',download:'Download',createMore:'Create more headshots',retry:'Retry generation',fileTicket:'File a support ticket',
  readyTitle:'🎉 Your headshots are ready',onWayTitle:'Your headshots are on the way',loadingOrder:'Loading your order…',generating:'Generating your headshots…',loadingHeadshots:'Loading your headshots…',
  closeBrowser:'✓ You can close this browser now',closeBrowserNote:'Generation runs on our servers — results in My creations in 15–30 minutes. We\'ll also email you.',
  statusReady:'Your headshots are ready!',statusFailed:'Something went wrong during generation — file a support ticket below and we will make it right.',
  statusGenerating:'Generating your headshots on our servers… this usually takes 15–30 minutes. ✅ You can close this tab now — results will appear in My creations and we\'ll email you when they\'re ready.',
  welcomeBack:'Welcome back',createAccountTitle:'Create your account',email:'Email',password:'Password',signup:'Sign up',working:'Working…',creatingAccount:'Creating your account…',loggingIn:'Logging you in…',
  alreadyAccount:'Already have an account?',newHere:'New here?',loggedInAs:'Logged in as {email}',loginUnavailable:'Login unavailable, try again.',photosSavedNote:"Your selected photos are saved on this device — after login you'll return to them, no re-upload.",
  createNew:'Create new headshots',myNote:'Orders keep generating on our servers even if you close your browser — check back here in 15–30 minutes, or wait for our email.',
  loginToSee:'Log in to see your creations.',loadingCreations:'Loading your creations…',noCreations:'No creations yet.',createMy:'Create my headshots',
  ready:'Ready',failed:'Failed',generatingBadge:'Generating…',queued:'Queued',headshotsSuffix:'headshots',photosCount:'{n} photos',
  readyNote:'Your headshots are ready to view and download.',failedNote:'Something went wrong with this creation.',generatingNote:'Still generating — tap View status to follow along.',
  viewHeadshots:'View headshots',viewDetails:'View details',viewStatus:'View status',getHelp:'Get help',
  adminTitle:'Admin — creation logs',adminLogin:'Log in with the admin account to see creation logs.',refresh:'Refresh logs',refreshing:'Refreshing…',refreshingLogs:'Refreshing logs…',loadingLogs:'Loading logs & tickets…',
  supportTickets:'Support tickets',noTickets:'No support tickets yet.',closeTicket:'Close ticket',reply:'Reply',sendReply:'Send reply',replyPh:'Type your reply…',supportReply:'Support reply',you:'You',clickToOpen:'Click to open / reply',replies:'replies',replySent:'Reply sent ✓',ticketUpdated:'Ticket updated ✓',reopenTicket:'Reopen ticket',orders:'Orders',events:'Generation events',noOrders:'No orders yet.',noEvents:'No events yet.',
  contactSupport:'Contact support',supportNote:"Problem with your headshots, payment, or download? File a ticket and we'll reply to your email.",
  ticketSent:'✓ Ticket sent',ticketRef:"Reference {ref}… — we'll reply to {email}.",sendAnother:'Send another',subject:'Subject',subjectPh:"e.g. My headshots don't look like me",
  orderId:'Order ID',copy:'Copy',copied:'Copied ✓',optional:'(optional)',orderIdPh:'From your order link, if you have one',message:'Message',messagePh:'What happened? What did you expect?',
  sending:'Sending…',sendTicket:'Send support ticket',sendingTicket:'Sending your ticket…',loadingTickets:'Loading your tickets…',yourTickets:'Your tickets',
  notFound:'Page not found',notFoundNote:"That link doesn't exist — but your headshots might.",privacyTitle:'Privacy Policy',termsTitle:'Terms of Service',
},
tr: {
  how:'Nasıl çalışır',styles:'Stiller',pricing:'Fiyat',faq:'SSS',home:'Ana sayfa',my:'Oluşturduklarım',login:'Giriş yap',logout:'Çıkış yap',support:'Destek',create:'Oluştur',language:'Dil',
  eyebrow:'8 yapay zekâ portresi · $20 · Stüdyosuz',heroTitle:'Stüdyosuz profesyonel portreler.',heroSub:'Çalışmayı tercih edenler için yapay zekâ portre üreteci.',
  heroBody:'Evden birkaç selfie yükleyin, LinkedIn ve iş sayfanız için 8 stüdyo kalitesinde portre alın.',
  check1:'✓ Yaklaşık 30 dakikada hazır',check2:'✓ $20 karşılığı 8 portre — abonelik yok',check3:'✓ Birçok stil ve arka plan',startNow:'Hemen başla',seePricing:'Fiyatı gör',
  step1t:'3–12 selfie yükleyin',step1:'Sadece sizin olduğunuz net, güncel fotoğraflar. Farklı açılar yardımcı olur.',step2t:'Görünümünüzü seçin',step2:'Stil, arka plan ve kıyafet seçin — kurumsaldan yaratıcıya.',
  step3t:'Bir kez $20 ödeyin',step3:'Stripe ile güvenli ödeme. Abonelik yok.',step4t:'Sekmeyi kapatın, sonra dönün',step4:'Ödemeden sonra tarayıcıyı kapatabilirsiniz — üretim sunucularımızda 15–30 dakika sürer. Portreler Oluşturduklarım bölümünde görünür, hazır olunca e-posta göndeririz.',
  stylesTitle:'Herkes için stiller',stylesNote:'Seçmek için stile dokunun. Aşağıdaki portreler hayalî kişilerin yapay zekâ örnekleridir — portreleriniz kendi selfie\'lerinizden üretilir.',aiExample:'YZ örneği',selected:'Seçildi ✓',
  corporate:'Kurumsal',corporateD:'Klasik, toplantıya hazır',creative:'Yaratıcı',creativeD:'Rahat, modern, ifadeli',linkedinD:'Temiz profil fotoğrafı görünümü',executive:'Yönetici',executiveD:'Premium, özgüvenli, resmî',
  createTitle:'Portrelerinizi oluşturun',dropTitle:'Selfie\'lerinizi buraya bırakın veya tıklayıp seçin',dropNote:'3–12 fotoğraf · JPG, PNG veya WebP · sadece siz, yüz görünür, iyi ışık',
  uploaded:'{n} / 12 yüklendi',readyCheck:' — hazır ✓',addMore:' — {n} tane daha ekleyin',removePhoto:'Fotoğrafı kaldır',
  modeQ:'Nasıl üretelim?',lora:'LoRA eğitimi',loraBadge:'Yeni pozlar',loraD:'Selfie\'lerinizle mini model eğitir (~15–25 dk). Yeni poz ve kıyafetler — kimlik öğrenilir, sapabilir.',
  faceTower:'Yüz + Kafa kulesi',faceBadge:'Yüz korunur · prototip',faceD:'Yüzünüzü/kafanızı selfie\'den korur, sadece kıyafet + arka plan üretir. Daha hızlı, yüz sizin kalır — poz selfie\'nizden gelir.',
  style:'Stil',background:'Arka plan',outfit:'Kıyafet',presentAs:'Kendimi şöyle sunuyorum *',select:'Seçin…',man:'Erkek',woman:'Kadın',nonbinary:'Non-binary',
  restored:'✓ {n} fotoğrafınız geri yüklendi — tekrar yüklemenize gerek yok.',loginNote:'Portre oluşturmak için giriş yapın — oluşturduklarınız hesabınıza kaydedilir.',loginNotePhotos:' Seçtiğiniz fotoğraflar bu cihazda saklı, girişten sonra burada olacak — tekrar yükleme yok.',
  createAccount:'Hesap oluştur',creating:'Sipariş oluşturuluyor…',creatingOrder:'Siparişiniz oluşturuluyor…',uploading:'{n} selfie yükleniyor…',checkout:'Ödeme başlatılıyor…',continueCheckout:'Ödemeye devam et — $20',loginContinue:'Devam etmek için giriş yap',
  dontClose:'⚠️ Yüklenirken bu sekmeyi kapatmayın!',dontCloseNote:'Bekleyin — ödeme bitince kapatabilirsiniz.',privacyNote:"Görüntülerinizi satmıyoruz. Selfie'lerinizi saklamıyoruz — üretimden sonra silinir. Portreleriniz siz silene kadar hesabınızda kalır.",agreePre:"18 yaşından büyüğüm ve ",agreeTerms:"Kullanım Şartları",agreeMid:" ile ",agreePrivacy:"Gizlilik Politikası",agreePost:"nı, üretim sonrası selfie silinmesi dahil, kabul ediyorum.",errLegal:"Lütfen önce Şartlar ve Gizlilik Politikası kutusunu işaretleyin.",deleteCreation:"Oluşturmayı sil",confirmDelete:"Bu oluşturma ve portreleri kalıcı silinsin mi? Geri alınamaz.",failedPolicy:"Üretim başarısız oldu. Selfie’leriniz gizlilik için silindi, bu sipariş tekrar üretilemez. Destek talebi oluşturun, iade isteyin veya tekrar yükleyip yeni sipariş başlatın.",createTicket:"Destek talebi oluştur",requestRefund:"İade iste",refundRequested:"İade istendi — ödediyseniz orijinal ödeme yönteminize iade edilir.",newOrder:"Yeni sipariş (tekrar yükle)",
  errMin:'Lütfen en az 3 selfie yükleyin (3–12 en iyisi).',errPresent:'Lütfen kendinizi nasıl sunduğunuzu seçin — Erkek, Kadın veya Non-binary.',
  pricingTitle:'Basit fiyat',oneTime:' tek seferlik',price1:'✓ 8 profesyonel YZ portresi paketi',price2:'✓ Seçtiğiniz stil, arka plan ve kıyafet',price3:'✓ Yüksek çözünürlüklü indirme',price4:'✓ Asla abonelik yok',getMine:'Portrelerimi al',
  faq1q:'Hangi fotoğrafları yüklemeliyim?',faq1:'Sadece sizin olduğunuz 3–12 net selfie, yüz tam görünür, iyi ışık. Güneş gözlüğü, şapka ve grup fotoğrafından kaçının.',
  faq2q:'Ne kadar sürer? Sekmeyi kapatabilir miyim?',faq2:'Yüklenirken kapatmayın. Ödemeden sonra evet — kapatın. Üretim 15–30 dakika sürer; portreler Oluşturduklarım bölümünde görünür, e-posta göndeririz.',
  faq3q:'Gerçekten sadece $20 mı?',faq3:'Evet — 8 portre, tek $20 ödeme, abonelik yok.',faq4q:'Fotoğraflarıma ne olur?',faq4:"Görüntülerinizi satmıyoruz. Selfie'ler sadece üretim için kullanılır ve üretim bitince veya başarısız olunca silinir — başarısız sipariş tekrar oynatılamaz; yeni sipariş için tekrar yükleyin veya iade isteyin. Portreler siz silene kadar hesabınızda kalır.",
  footerTag:'Stüdyosuz profesyonel portreler.',createHeadshots:'Portre oluştur',privacy:'Gizlilik',terms:'Şartlar',admin:'Yönetici',footerNote:'YZ görüntüleri kusursuz benzerlik olmayabilir. Sipariş bağlantınızı gizli tutun.',
  backHome:'← Ana sayfaya dön',loading:'Yükleniyor…',download:'İndir',createMore:'Daha fazla portre oluştur',retry:'Üretimi tekrar dene',fileTicket:'Destek talebi aç',
  readyTitle:'🎉 Portreleriniz hazır',onWayTitle:'Portreleriniz hazırlanıyor',loadingOrder:'Siparişiniz yükleniyor…',generating:'Portreleriniz üretiliyor…',loadingHeadshots:'Portreleriniz yükleniyor…',
  closeBrowser:'✓ Bu tarayıcıyı şimdi kapatabilirsiniz',closeBrowserNote:'Üretim sunucularımızda sürüyor — sonuçlar 15–30 dakikada Oluşturduklarım bölümünde. E-posta da göndeririz.',
  statusReady:'Portreleriniz hazır!',statusFailed:'Üretimde bir şeyler ters gitti — aşağıdan destek talebi açın, düzeltelim.',
  statusGenerating:'Portreleriniz sunucularımızda üretiliyor… genellikle 15–30 dakika. ✅ Sekmeyi kapatabilirsiniz — sonuçlar Oluşturduklarım bölümünde görünür, e-posta göndeririz.',
  welcomeBack:'Tekrar hoş geldiniz',createAccountTitle:'Hesabınızı oluşturun',email:'E-posta',password:'Şifre',signup:'Kayıt ol',working:'Çalışılıyor…',creatingAccount:'Hesabınız oluşturuluyor…',loggingIn:'Giriş yapılıyor…',
  alreadyAccount:'Zaten hesabınız var mı?',newHere:'Yeni misiniz?',loggedInAs:'{email} olarak giriş yapıldı',loginUnavailable:'Giriş kullanılamıyor, tekrar deneyin.',photosSavedNote:'Seçtiğiniz fotoğraflar bu cihazda saklı — girişten sonra onlara döneceksiniz, tekrar yükleme yok.',
  createNew:'Yeni portre oluştur',myNote:'Tarayıcıyı kapatsanız bile siparişler sunucularımızda üretilmeye devam eder — 15–30 dakika sonra buraya bakın veya e-postamızı bekleyin.',
  loginToSee:'Oluşturduklarınızı görmek için giriş yapın.',loadingCreations:'Oluşturduklarınız yükleniyor…',noCreations:'Henüz oluşturulan yok.',createMy:'Portrelerimi oluştur',
  ready:'Hazır',failed:'Başarısız',generatingBadge:'Üretiliyor…',queued:'Sırada',headshotsSuffix:'portreleri',photosCount:'{n} fotoğraf',
  readyNote:'Portreleriniz görüntülenmeye ve indirilmeye hazır.',failedNote:'Bu oluşturmada bir şeyler ters gitti.',generatingNote:'Hâlâ üretiliyor — takip için Durumu gör\'e dokunun.',
  viewHeadshots:'Portreleri gör',viewDetails:'Ayrıntıları gör',viewStatus:'Durumu gör',getHelp:'Yardım al',
  adminTitle:'Yönetici — oluşturma kayıtları',adminLogin:'Kayıtları görmek için yönetici hesabıyla giriş yapın.',refresh:'Kayıtları yenile',refreshing:'Yenileniyor…',refreshingLogs:'Kayıtlar yenileniyor…',loadingLogs:'Kayıtlar ve talepler yükleniyor…',
  supportTickets:'Destek talepleri',noTickets:'Henüz destek talebi yok.',closeTicket:'Talebi kapat',reply:'Yanıtla',sendReply:'Yanıtı gönder',replyPh:'Yanıtınızı yazın…',supportReply:'Destek yanıtı',you:'Siz',clickToOpen:'Açmak / yanıtlamak için tıklayın',replies:'yanıt',replySent:'Yanıt gönderildi ✓',ticketUpdated:'Talep güncellendi ✓',reopenTicket:'Talebi yeniden aç',orders:'Siparişler',events:'Üretim olayları',noOrders:'Henüz sipariş yok.',noEvents:'Henüz olay yok.',
  contactSupport:'Destekle iletişime geçin',supportNote:'Portre, ödeme veya indirmeyle ilgili sorun mu var? Talep açın, e-postanıza cevap verelim.',
  ticketSent:'✓ Talep gönderildi',ticketRef:'Referans {ref}… — {email} adresine cevap vereceğiz.',sendAnother:'Bir tane daha gönder',subject:'Konu',subjectPh:'örn. Portrelerim bana benzemiyor',
  orderId:'Sipariş No',copy:'Kopyala',copied:'Kopyalandı ✓',optional:'(isteğe bağlı)',orderIdPh:'Varsa sipariş bağlantınızdan',message:'Mesaj',messagePh:'Ne oldu? Ne bekliyordunuz?',
  sending:'Gönderiliyor…',sendTicket:'Destek talebi gönder',sendingTicket:'Talebiniz gönderiliyor…',loadingTickets:'Talepleriniz yükleniyor…',yourTickets:'Talepleriniz',
  notFound:'Sayfa bulunamadı',notFoundNote:'Bu bağlantı yok — ama portreleriniz olabilir.',privacyTitle:'Gizlilik Politikası',termsTitle:'Kullanım Şartları',
},
es: {
  how:'Cómo funciona',styles:'Estilos',pricing:'Precio',faq:'Preguntas',home:'Inicio',my:'Mis creaciones',login:'Iniciar sesión',logout:'Cerrar sesión',support:'Soporte',create:'Crear',language:'Idioma',
  eyebrow:'8 retratos IA · $20 · Sin estudio',heroTitle:'Retratos profesionales sin estudio.',heroSub:'El generador de retratos IA para quienes prefieren trabajar.',
  heroBody:'Sube algunas selfies desde casa y obtén 8 retratos de calidad de estudio para LinkedIn y tu página de empresa.',
  check1:'✓ Listos en unos 30 minutos',check2:'✓ 8 retratos por $20 — sin suscripción',check3:'✓ Múltiples estilos y fondos',startNow:'Empezar ahora',seePricing:'Ver precio',
  step1t:'Sube 3–12 selfies',step1:'Fotos claras y recientes solo de ti. Diferentes ángulos ayudan.',step2t:'Elige tu estilo',step2:'Elige estilo, fondo y ropa — corporativo a creativo.',
  step3t:'Paga $20 una vez',step3:'Pago seguro con Stripe. Sin suscripción.',step4t:'Cierra la pestaña y vuelve luego',step4:'Tras el pago puedes cerrar el navegador — la generación tarda 15–30 minutos. Tus retratos aparecen en Mis creaciones y te escribiremos.',
  stylesTitle:'Estilos para todos',stylesNote:'Toca un estilo para elegirlo. Los retratos son ejemplos IA de personas ficticias — los tuyos se generan de tus selfies.',aiExample:'Ejemplo IA',selected:'Seleccionado ✓',
  corporate:'Corporativo',corporateD:'Clásico, listo para la oficina',creative:'Creativo',creativeD:'Relajado, moderno, expresivo',linkedinD:'Foto de perfil limpia',executive:'Ejecutivo',executiveD:'Premium, seguro, formal',
  createTitle:'Crea tus retratos',dropTitle:'Suelta tus selfies aquí o haz clic para buscar',dropNote:'3–12 fotos · JPG, PNG o WebP · solo tú, cara visible, buena luz',
  uploaded:'{n} / 12 subidas',readyCheck:' — listo ✓',addMore:' — añade {n} más',removePhoto:'Quitar foto',
  modeQ:'¿Cómo generamos?',lora:'Entrenamiento LoRA',loraBadge:'Nuevas poses',loraD:'Entrena un mini modelo con tus selfies (~15–25 min). Nuevas poses y ropa — la identidad se aprende y puede variar.',
  faceTower:'Torre Cara + Cabeza',faceBadge:'Cara preservada · prototipo',faceD:'Mantiene tu cara/cabeza de una selfie y genera solo ropa + fondo. Más rápido, tu cara se mantiene.',
  style:'Estilo',background:'Fondo',outfit:'Ropa',presentAs:'Me presento como *',select:'Seleccionar…',man:'Hombre',woman:'Mujer',nonbinary:'No binario',
  restored:'✓ Tus {n} fotos están restauradas — no necesitas subirlas de nuevo.',loginNote:'Inicia sesión para crear tus retratos — se guardan en tu cuenta.',loginNotePhotos:' Tus fotos están guardadas en este dispositivo y estarán aquí tras iniciar sesión.',
  createAccount:'Crear cuenta',creating:'Creando pedido…',creatingOrder:'Creando tu pedido…',uploading:'Subiendo {n} selfies…',checkout:'Iniciando pago…',continueCheckout:'Continuar al pago — $20',loginContinue:'Iniciar sesión para continuar',
  dontClose:'⚠️ ¡No cierres esta pestaña mientras sube!',dontCloseNote:'Espera — cuando termine el pago, puedes cerrarla.',privacyNote:"No vendemos tus imágenes. No guardamos tus selfies: se eliminan tras la generación. Tus retratos quedan en tu cuenta hasta que los elimines.",agreePre:"Tengo 18 años o más y acepto los ",agreeTerms:"Términos de servicio",agreeMid:" y la ",agreePrivacy:"Política de privacidad",agreePost:", incluida la eliminación de selfies tras la generación.",errLegal:"Marca la casilla para aceptar los Términos y la Privacidad primero.",deleteCreation:"Eliminar creación",confirmDelete:"¿Eliminar esta creación y sus retratos permanentemente? No se puede deshacer.",failedPolicy:"La generación falló. Tus selfies se eliminaron por privacidad, no podemos repetir este pedido. Crea un ticket, pide reembolso o inicia un pedido nuevo volviendo a subir.",createTicket:"Crear ticket",requestRefund:"Solicitar reembolso",refundRequested:"Reembolso solicitado: se devolverá a tu método de pago original si pagaste.",newOrder:"Pedido nuevo (volver a subir)",
  errMin:'Sube al menos 3 selfies (3–12 funciona mejor).',errPresent:'Selecciona cómo te presentas — Hombre, Mujer o No binario.',
  pricingTitle:'Precio simple',oneTime:' pago único',price1:'✓ Pack de 8 retratos IA profesionales',price2:'✓ Tu estilo, fondo y ropa elegidos',price3:'✓ Descargas en alta resolución',price4:'✓ Sin suscripción, nunca',getMine:'Obtener mis retratos',
  faq1q:'¿Qué fotos subo?',faq1:'3–12 selfies claras solo de ti, cara visible, buena luz. Evita gafas de sol, gorras y fotos de grupo.',
  faq2q:'¿Cuánto tarda? ¿Puedo cerrar la pestaña?',faq2:'No la cierres mientras sube. Tras el pago, sí. La generación tarda 15–30 minutos; aparecerán en Mis creaciones y te escribiremos.',
  faq3q:'¿De verdad solo $20?',faq3:'Sí — 8 retratos, un pago de $20, sin suscripción.',faq4q:'¿Qué pasa con mis fotos?',faq4:"No vendemos tus imágenes. Las selfies solo se usan para generar y se eliminan al terminar o fallar — un pedido fallido no se puede repetir; vuelve a subir para un pedido nuevo o pide reembolso. Los retratos quedan hasta que elimines la creación.",
  footerTag:'Retratos profesionales, sin estudio.',createHeadshots:'Crear retratos',privacy:'Privacidad',terms:'Términos',admin:'Admin',footerNote:'Las imágenes IA pueden no ser un parecido perfecto. Mantén privado tu enlace de pedido.',
  backHome:'← Volver al inicio',loading:'Cargando…',download:'Descargar',createMore:'Crear más retratos',retry:'Reintentar generación',fileTicket:'Abrir ticket de soporte',
  readyTitle:'🎉 Tus retratos están listos',onWayTitle:'Tus retratos están en camino',loadingOrder:'Cargando tu pedido…',generating:'Generando tus retratos…',loadingHeadshots:'Cargando tus retratos…',
  closeBrowser:'✓ Ya puedes cerrar este navegador',closeBrowserNote:'La generación sigue en nuestros servidores — resultados en Mis creaciones en 15–30 minutos. También te escribiremos.',
  statusReady:'¡Tus retratos están listos!',statusFailed:'Algo salió mal en la generación — abre un ticket abajo y lo arreglamos.',
  statusGenerating:'Generando tus retratos en nuestros servidores… suele tardar 15–30 minutos. ✅ Puedes cerrar esta pestaña — aparecerán en Mis creaciones y te escribiremos.',
  welcomeBack:'Bienvenido de nuevo',createAccountTitle:'Crea tu cuenta',email:'Correo',password:'Contraseña',signup:'Registrarse',working:'Trabajando…',creatingAccount:'Creando tu cuenta…',loggingIn:'Iniciando sesión…',
  alreadyAccount:'¿Ya tienes cuenta?',newHere:'¿Nuevo aquí?',loggedInAs:'Sesión como {email}',loginUnavailable:'Inicio no disponible, inténtalo de nuevo.',photosSavedNote:'Tus fotos están guardadas en este dispositivo — tras iniciar sesión volverás a ellas.',
  createNew:'Crear nuevos retratos',myNote:'Los pedidos siguen generándose aunque cierres el navegador — vuelve en 15–30 minutos o espera nuestro correo.',
  loginToSee:'Inicia sesión para ver tus creaciones.',loadingCreations:'Cargando tus creaciones…',noCreations:'Aún no hay creaciones.',createMy:'Crear mis retratos',
  ready:'Listo',failed:'Falló',generatingBadge:'Generando…',queued:'En cola',headshotsSuffix:'retratos',photosCount:'{n} fotos',
  readyNote:'Tus retratos están listos para ver y descargar.',failedNote:'Algo salió mal con esta creación.',generatingNote:'Aún generando — toca Ver estado para seguir.',
  viewHeadshots:'Ver retratos',viewDetails:'Ver detalles',viewStatus:'Ver estado',getHelp:'Obtener ayuda',
  adminTitle:'Admin — registros de creación',adminLogin:'Inicia sesión con la cuenta admin para ver registros.',refresh:'Actualizar registros',refreshing:'Actualizando…',refreshingLogs:'Actualizando registros…',loadingLogs:'Cargando registros y tickets…',
  supportTickets:'Tickets de soporte',noTickets:'Aún no hay tickets.',closeTicket:'Cerrar ticket',reply:'Responder',sendReply:'Enviar respuesta',replyPh:'Escribe tu respuesta…',supportReply:'Respuesta de soporte',you:'Tú',clickToOpen:'Haz clic para abrir / responder',replies:'respuestas',replySent:'Respuesta enviada ✓',ticketUpdated:'Ticket actualizado ✓',reopenTicket:'Reabrir ticket',orders:'Pedidos',events:'Eventos de generación',noOrders:'Aún no hay pedidos.',noEvents:'Aún no hay eventos.',
  contactSupport:'Contactar soporte',supportNote:'¿Problema con retratos, pago o descarga? Abre un ticket y responderemos a tu correo.',
  ticketSent:'✓ Ticket enviado',ticketRef:'Referencia {ref}… — responderemos a {email}.',sendAnother:'Enviar otro',subject:'Asunto',subjectPh:'ej. Mis retratos no se parecen a mí',
  orderId:'ID de pedido',copy:'Copiar',copied:'Copiado ✓',optional:'(opcional)',orderIdPh:'De tu enlace de pedido, si tienes uno',message:'Mensaje',messagePh:'¿Qué pasó? ¿Qué esperabas?',
  sending:'Enviando…',sendTicket:'Enviar ticket de soporte',sendingTicket:'Enviando tu ticket…',loadingTickets:'Cargando tus tickets…',yourTickets:'Tus tickets',
  notFound:'Página no encontrada',notFoundNote:'Ese enlace no existe — pero tus retratos quizá sí.',privacyTitle:'Política de privacidad',termsTitle:'Términos de servicio',
},
fr: {
  how:'Comment ça marche',styles:'Styles',pricing:'Tarif',faq:'FAQ',home:'Accueil',my:'Mes créations',login:'Se connecter',logout:'Se déconnecter',support:'Support',create:'Créer',language:'Langue',
  eyebrow:'8 portraits IA · 20 $ · Sans studio',heroTitle:'Portraits professionnels sans studio.',heroSub:'Le générateur de portraits IA pour ceux qui préfèrent travailler.',
  heroBody:'Téléversez quelques selfies depuis chez vous et obtenez 8 portraits qualité studio pour LinkedIn et votre page entreprise.',
  check1:'✓ Prêts en environ 30 minutes',check2:'✓ 8 portraits pour 20 $ — sans abonnement',check3:'✓ Plusieurs styles et fonds',startNow:'Commencer',seePricing:'Voir le tarif',
  step1t:'Téléversez 3–12 selfies',step1:'Photos claires et récentes de vous seul. Différents angles aident.',step2t:'Choisissez votre look',step2:'Style, fond et tenue — corporate à créatif.',
  step3t:'Payez 20 $ une fois',step3:'Paiement sécurisé Stripe. Sans abonnement.',step4t:'Fermez l\'onglet, revenez plus tard',step4:'Après le paiement, fermez le navigateur — génération 15–30 minutes sur nos serveurs. Portraits dans Mes créations, e-mail à la fin.',
  stylesTitle:'Des styles pour tous',stylesNote:'Touchez un style pour le choisir. Portraits ci-dessous : exemples IA de personnes fictives — les vôtres viennent de vos selfies.',aiExample:'Exemple IA',selected:'Sélectionné ✓',
  corporate:'Corporate',corporateD:'Classique, prêt pour le bureau',creative:'Créatif',creativeD:'Détendu, moderne, expressif',linkedinD:'Photo de profil propre',executive:'Exécutif',executiveD:'Premium, confiant, formel',
  createTitle:'Créez vos portraits',dropTitle:'Déposez vos selfies ici, ou cliquez pour parcourir',dropNote:'3–12 photos · JPG, PNG ou WebP · vous seul, visage visible, bonne lumière',
  uploaded:'{n} / 12 téléversées',readyCheck:' — prêt ✓',addMore:' — ajoutez-en {n}',removePhoto:'Retirer la photo',
  modeQ:'Comment générer ?',lora:'Entraînement LoRA',loraBadge:'Nouvelles poses',loraD:'Entraîne un mini-modèle sur vos selfies (~15–25 min). Nouvelles poses et tenues — identité apprise, peut dériver.',
  faceTower:'Tour Visage + Tête',faceBadge:'Visage préservé · prototype',faceD:'Garde votre visage/tête d\'un selfie et génère seulement vêtements + fond. Plus rapide, visage inchangé.',
  style:'Style',background:'Fond',outfit:'Tenue',presentAs:'Je me présente comme *',select:'Sélectionner…',man:'Homme',woman:'Femme',nonbinary:'Non-binaire',
  restored:'✓ Vos {n} photos sont restaurées — pas besoin de les retéléverser.',loginNote:'Connectez-vous pour créer vos portraits — sauvegardés sur votre compte.',loginNotePhotos:' Vos photos sont sauvegardées sur cet appareil et seront là après connexion.',
  createAccount:'Créer un compte',creating:'Création de la commande…',creatingOrder:'Création de votre commande…',uploading:'Téléversement de {n} selfies…',checkout:'Démarrage du paiement…',continueCheckout:'Continuer vers le paiement — 20 $',loginContinue:'Se connecter pour continuer',
  dontClose:'⚠️ Ne fermez pas cet onglet pendant le téléversement !',dontCloseNote:'Patientez — après le paiement, vous pourrez le fermer.',privacyNote:"Nous ne vendons pas vos images. Nous ne conservons pas vos selfies : ils sont supprimés après génération. Vos portraits restent dans votre compte jusqu’à suppression.",agreePre:"J’ai 18 ans ou plus et j’accepte les ",agreeTerms:"Conditions d’utilisation",agreeMid:" et la ",agreePrivacy:"Politique de confidentialité",agreePost:", y compris la suppression des selfies après génération.",errLegal:"Cochez d’abord la case pour accepter les Conditions et la Confidentialité.",deleteCreation:"Supprimer la création",confirmDelete:"Supprimer définitivement cette création et ses portraits ? Irréversible.",failedPolicy:"La génération a échoué. Vos selfies ont été supprimés pour confidentialité, impossible de rejouer cette commande. Créez un ticket, demandez un remboursement ou recommencez en téléversant à nouveau.",createTicket:"Créer un ticket",requestRefund:"Demander un remboursement",refundRequested:"Remboursement demandé : vers votre moyen de paiement d’origine si vous avez payé.",newOrder:"Nouvelle commande (re-téléverser)",
  errMin:'Téléversez au moins 3 selfies (3–12 idéal).',errPresent:'Sélectionnez votre présentation — Homme, Femme ou Non-binaire.',
  pricingTitle:'Tarif simple',oneTime:' paiement unique',price1:'✓ Pack de 8 portraits IA professionnels',price2:'✓ Style, fond et tenue choisis',price3:'✓ Téléchargements haute résolution',price4:'✓ Jamais d\'abonnement',getMine:'Obtenir mes portraits',
  faq1q:'Quelles photos téléverser ?',faq1:'3–12 selfies clairs de vous seul, visage visible, bonne lumière. Évitez lunettes de soleil, chapeaux, photos de groupe.',
  faq2q:'Combien de temps ? Puis-je fermer l\'onglet ?',faq2:'Pas pendant le téléversement. Après le paiement, oui. Génération 15–30 minutes ; portraits dans Mes créations, e-mail envoyé.',
  faq3q:'Vraiment seulement 20 $ ?',faq3:'Oui — 8 portraits, un paiement de 20 $, sans abonnement.',faq4q:'Que deviennent mes photos ?',faq4:"Nous ne vendons pas vos images. Les selfies servent uniquement à générer et sont supprimés à la fin ou en cas d’échec — une commande échouée ne peut pas être rejouée ; téléversez à nouveau pour une nouvelle commande ou demandez un remboursement. Les portraits restent jusqu’à suppression.",
  footerTag:'Portraits professionnels, sans studio.',createHeadshots:'Créer des portraits',privacy:'Confidentialité',terms:'Conditions',admin:'Admin',footerNote:'Les images IA peuvent ne pas être une ressemblance parfaite. Gardez votre lien de commande privé.',
  backHome:'← Retour à l\'accueil',loading:'Chargement…',download:'Télécharger',createMore:'Créer plus de portraits',retry:'Réessayer la génération',fileTicket:'Ouvrir un ticket support',
  readyTitle:'🎉 Vos portraits sont prêts',onWayTitle:'Vos portraits arrivent',loadingOrder:'Chargement de votre commande…',generating:'Génération de vos portraits…',loadingHeadshots:'Chargement de vos portraits…',
  closeBrowser:'✓ Vous pouvez fermer ce navigateur',closeBrowserNote:'Génération sur nos serveurs — résultats dans Mes créations en 15–30 minutes. E-mail aussi envoyé.',
  statusReady:'Vos portraits sont prêts !',statusFailed:'Un problème pendant la génération — ouvrez un ticket ci-dessous, nous corrigerons.',
  statusGenerating:'Génération sur nos serveurs… généralement 15–30 minutes. ✅ Fermez cet onglet — résultats dans Mes créations, e-mail envoyé.',
  welcomeBack:'Bon retour',createAccountTitle:'Créez votre compte',email:'E-mail',password:'Mot de passe',signup:"S'inscrire",working:'En cours…',creatingAccount:'Création de votre compte…',loggingIn:'Connexion…',
  alreadyAccount:'Déjà un compte ?',newHere:'Nouveau ici ?',loggedInAs:'Connecté en tant que {email}',loginUnavailable:'Connexion indisponible, réessayez.',photosSavedNote:'Vos photos sont sauvegardées sur cet appareil — après connexion, vous y reviendrez.',
  createNew:'Créer de nouveaux portraits',myNote:'Les commandes continuent même navigateur fermé — revenez dans 15–30 minutes ou attendez notre e-mail.',
  loginToSee:'Connectez-vous pour voir vos créations.',loadingCreations:'Chargement de vos créations…',noCreations:'Aucune création pour le moment.',createMy:'Créer mes portraits',
  ready:'Prêt',failed:'Échoué',generatingBadge:'Génération…',queued:'En file',headshotsSuffix:'portraits',photosCount:'{n} photos',
  readyNote:'Vos portraits sont prêts à voir et télécharger.',failedNote:'Un problème avec cette création.',generatingNote:'Toujours en génération — touchez Voir le statut.',
  viewHeadshots:'Voir les portraits',viewDetails:'Voir les détails',viewStatus:'Voir le statut',getHelp:'Obtenir de l\'aide',
  adminTitle:'Admin — journaux de création',adminLogin:'Connectez-vous avec le compte admin pour voir les journaux.',refresh:'Actualiser les journaux',refreshing:'Actualisation…',refreshingLogs:'Actualisation des journaux…',loadingLogs:'Chargement journaux et tickets…',
  supportTickets:'Tickets support',noTickets:'Aucun ticket pour le moment.',closeTicket:'Fermer le ticket',reply:'Répondre',sendReply:'Envoyer la réponse',replyPh:'Écrivez votre réponse…',supportReply:'Réponse du support',you:'Vous',clickToOpen:'Cliquez pour ouvrir / répondre',replies:'réponses',replySent:'Réponse envoyée ✓',ticketUpdated:'Ticket mis à jour ✓',reopenTicket:'Rouvrir le ticket',orders:'Commandes',events:'Événements de génération',noOrders:'Aucune commande.',noEvents:'Aucun événement.',
  contactSupport:'Contacter le support',supportNote:'Problème portraits, paiement ou téléchargement ? Ouvrez un ticket, réponse par e-mail.',
  ticketSent:'✓ Ticket envoyé',ticketRef:'Référence {ref}… — réponse à {email}.',sendAnother:'En envoyer un autre',subject:'Sujet',subjectPh:'ex. Mes portraits ne me ressemblent pas',
  orderId:'ID de commande',copy:'Copier',copied:'Copié ✓',optional:'(optionnel)',orderIdPh:'Depuis votre lien de commande, si vous en avez un',message:'Message',messagePh:'Que s\'est-il passé ? Qu\'attendiez-vous ?',
  sending:'Envoi…',sendTicket:'Envoyer le ticket support',sendingTicket:'Envoi de votre ticket…',loadingTickets:'Chargement de vos tickets…',yourTickets:'Vos tickets',
  notFound:'Page introuvable',notFoundNote:'Ce lien n\'existe pas — mais vos portraits peut-être.',privacyTitle:'Politique de confidentialité',termsTitle:"Conditions d'utilisation",
},
de: {
  how:'So funktioniert es',styles:'Stile',pricing:'Preis',faq:'FAQ',home:'Start',my:'Meine Kreationen',login:'Anmelden',logout:'Abmelden',support:'Support',create:'Erstellen',language:'Sprache',
  eyebrow:'8 KI-Porträts · $20 · Kein Studio',heroTitle:'Professionelle Porträts ohne Studio.',heroSub:'Der KI-Porträtgenerator für Menschen, die lieber arbeiten.',
  heroBody:'Lade ein paar Selfies von zu Hause hoch und erhalte 8 Porträts in Studioqualität für LinkedIn und deine Firmenseite.',
  check1:'✓ In ca. 30 Minuten bereit',check2:'✓ 8 Porträts für $20 — kein Abo',check3:'✓ Viele Stile & Hintergründe',startNow:'Jetzt starten',seePricing:'Preis ansehen',
  step1t:'3–12 Selfies hochladen',step1:'Klare, aktuelle Fotos nur von dir. Verschiedene Winkel helfen.',step2t:'Look wählen',step2:'Stil, Hintergrund und Outfit wählen — Business bis kreativ.',
  step3t:'Einmal $20 zahlen',step3:'Sicherer Checkout mit Stripe. Kein Abo.',step4t:'Tab schließen, später zurückkommen',step4:'Nach dem Checkout Browser schließen — Generierung 15–30 Minuten auf unseren Servern. Porträts unter Meine Kreationen, E-Mail wenn fertig.',
  stylesTitle:'Stile für alle',stylesNote:'Stil antippen zum Auswählen. Porträts unten sind KI-Beispiele fiktiver Personen — deine entstehen aus deinen Selfies.',aiExample:'KI-Beispiel',selected:'Ausgewählt ✓',
  corporate:'Business',corporateD:'Klassisch, bürotauglich',creative:'Kreativ',creativeD:'Entspannt, modern, ausdrucksstark',linkedinD:'Sauberer Profilfoto-Look',executive:'Executive',executiveD:'Premium, souverän, formell',
  createTitle:'Porträts erstellen',dropTitle:'Selfies hier ablegen oder klicken zum Durchsuchen',dropNote:'3–12 Fotos · JPG, PNG oder WebP · nur du, Gesicht sichtbar, gutes Licht',
  uploaded:'{n} / 12 hochgeladen',readyCheck:' — bereit ✓',addMore:' — {n} weitere hinzufügen',removePhoto:'Foto entfernen',
  modeQ:'Wie generieren?',lora:'LoRA-Training',loraBadge:'Neue Posen',loraD:'Trainiert ein Mini-Modell auf deinen Selfies (~15–25 Min). Neue Posen und Outfits — Identität wird gelernt, kann abweichen.',
  faceTower:'Gesicht + Kopf-Turm',faceBadge:'Gesicht erhalten · Prototyp',faceD:'Behält Gesicht/Kopf aus einem Selfie und generiert nur Kleidung + Hintergrund. Schneller, Gesicht bleibt deins.',
  style:'Stil',background:'Hintergrund',outfit:'Outfit',presentAs:'Ich präsentiere mich als *',select:'Auswählen…',man:'Mann',woman:'Frau',nonbinary:'Nicht-binär',
  restored:'✓ Deine {n} Fotos sind wiederhergestellt — kein erneutes Hochladen nötig.',loginNote:'Melde dich an, um Porträts zu erstellen — gespeichert in deinem Konto.',loginNotePhotos:' Deine Fotos sind auf diesem Gerät gespeichert und nach Anmeldung hier.',
  createAccount:'Konto erstellen',creating:'Bestellung wird erstellt…',creatingOrder:'Deine Bestellung wird erstellt…',uploading:'{n} Selfies werden hochgeladen…',checkout:'Checkout startet…',continueCheckout:'Weiter zum Checkout — $20',loginContinue:'Anmelden zum Fortfahren',
  dontClose:'⚠️ Tab während Upload nicht schließen!',dontCloseNote:'Warte — nach Checkout kannst du ihn schließen.',privacyNote:"Wir verkaufen deine Bilder nicht. Wir speichern deine Selfies nicht — sie werden nach der Generierung gelöscht. Deine Porträts bleiben in deinem Konto, bis du sie löschst.",agreePre:"Ich bin 18 oder älter und stimme den ",agreeTerms:"Nutzungsbedingungen",agreeMid:" und der ",agreePrivacy:"Datenschutzerklärung",agreePost:" zu, einschließlich Selfie-Löschung nach Generierung.",errLegal:"Bitte zuerst Bedingungen und Datenschutz akzeptieren.",deleteCreation:"Erstellung löschen",confirmDelete:"Diese Erstellung und Porträts endgültig löschen? Nicht rückgängig zu machen.",failedPolicy:"Generierung fehlgeschlagen. Selfies wurden aus Datenschutzgründen gelöscht, diese Bestellung kann nicht wiederholt werden. Erstelle ein Ticket, fordere Rückerstattung oder starte neu mit erneutem Upload.",createTicket:"Ticket erstellen",requestRefund:"Rückerstattung anfordern",refundRequested:"Rückerstattung angefordert — auf deine ursprüngliche Zahlungsmethode, falls bezahlt.",newOrder:"Neue Bestellung (erneut hochladen)",
  errMin:'Bitte mindestens 3 Selfies hochladen (3–12 am besten).',errPresent:'Bitte Präsentation wählen — Mann, Frau oder Nicht-binär.',
  pricingTitle:'Einfacher Preis',oneTime:' einmalig',price1:'✓ Paket mit 8 professionellen KI-Porträts',price2:'✓ Gewählter Stil, Hintergrund & Outfit',price3:'✓ Downloads in hoher Auflösung',price4:'✓ Niemals ein Abo',getMine:'Meine Porträts holen',
  faq1q:'Welche Fotos hochladen?',faq1:'3–12 klare Selfies nur von dir, Gesicht sichtbar, gutes Licht. Keine Sonnenbrille, Hüte, Gruppenfotos.',
  faq2q:'Wie lange dauert es? Tab schließen?',faq2:'Während Upload nicht. Nach Checkout ja. Generierung 15–30 Minuten; Porträts unter Meine Kreationen, E-Mail folgt.',
  faq3q:'Wirklich nur $20?',faq3:'Ja — 8 Porträts, eine $20-Zahlung, kein Abo.',faq4q:'Was passiert mit meinen Fotos?',faq4:"Wir verkaufen deine Bilder nicht. Selfies werden nur zur Generierung genutzt und danach oder bei Fehlschlag gelöscht — eine fehlgeschlagene Bestellung kann nicht wiederholt werden; lade für eine neue Bestellung erneut hoch oder fordere Rückerstattung. Porträts bleiben bis zum Löschen.",
  footerTag:'Professionelle Porträts, ohne Studio.',createHeadshots:'Porträts erstellen',privacy:'Datenschutz',terms:'AGB',admin:'Admin',footerNote:'KI-Bilder sind evtl. keine perfekte Ähnlichkeit. Bestelllink privat halten.',
  backHome:'← Zurück zur Startseite',loading:'Laden…',download:'Herunterladen',createMore:'Mehr Porträts erstellen',retry:'Generierung wiederholen',fileTicket:'Support-Ticket öffnen',
  readyTitle:'🎉 Deine Porträts sind bereit',onWayTitle:'Deine Porträts sind unterwegs',loadingOrder:'Bestellung wird geladen…',generating:'Porträts werden generiert…',loadingHeadshots:'Porträts werden geladen…',
  closeBrowser:'✓ Browser kann jetzt geschlossen werden',closeBrowserNote:'Generierung auf unseren Servern — Ergebnisse in 15–30 Minuten unter Meine Kreationen. E-Mail folgt.',
  statusReady:'Deine Porträts sind bereit!',statusFailed:'Etwas ging bei der Generierung schief — Ticket unten öffnen, wir machen es gut.',
  statusGenerating:'Generierung auf unseren Servern… meist 15–30 Minuten. ✅ Tab kann geschlossen werden — Ergebnisse unter Meine Kreationen, E-Mail folgt.',
  welcomeBack:'Willkommen zurück',createAccountTitle:'Konto erstellen',email:'E-Mail',password:'Passwort',signup:'Registrieren',working:'Arbeiten…',creatingAccount:'Konto wird erstellt…',loggingIn:'Anmeldung…',
  alreadyAccount:'Schon ein Konto?',newHere:'Neu hier?',loggedInAs:'Angemeldet als {email}',loginUnavailable:'Anmeldung nicht verfügbar, erneut versuchen.',photosSavedNote:'Deine Fotos sind auf diesem Gerät gespeichert — nach Anmeldung kehrst du zu ihnen zurück.',
  createNew:'Neue Porträts erstellen',myNote:'Bestellungen generieren weiter, auch bei geschlossenem Browser — in 15–30 Minuten hier prüfen oder E-Mail abwarten.',
  loginToSee:'Anmelden, um Kreationen zu sehen.',loadingCreations:'Kreationen werden geladen…',noCreations:'Noch keine Kreationen.',createMy:'Meine Porträts erstellen',
  ready:'Bereit',failed:'Fehlgeschlagen',generatingBadge:'Generieren…',queued:'In Warteschlange',headshotsSuffix:'Porträts',photosCount:'{n} Fotos',
  readyNote:'Deine Porträts sind bereit zum Ansehen und Herunterladen.',failedNote:'Etwas ging mit dieser Kreation schief.',generatingNote:'Noch am Generieren — Status ansehen antippen.',
  viewHeadshots:'Porträts ansehen',viewDetails:'Details ansehen',viewStatus:'Status ansehen',getHelp:'Hilfe erhalten',
  adminTitle:'Admin — Erstellungsprotokolle',adminLogin:'Mit Admin-Konto anmelden, um Protokolle zu sehen.',refresh:'Protokolle aktualisieren',refreshing:'Aktualisieren…',refreshingLogs:'Protokolle aktualisieren…',loadingLogs:'Protokolle & Tickets laden…',
  supportTickets:'Support-Tickets',noTickets:'Noch keine Tickets.',closeTicket:'Ticket schließen',reply:'Antworten',sendReply:'Antwort senden',replyPh:'Antwort eingeben…',supportReply:'Support-Antwort',you:'Sie',clickToOpen:'Zum Öffnen / Antworten klicken',replies:'Antworten',replySent:'Antwort gesendet ✓',ticketUpdated:'Ticket aktualisiert ✓',reopenTicket:'Ticket wieder öffnen',orders:'Bestellungen',events:'Generierungsereignisse',noOrders:'Noch keine Bestellungen.',noEvents:'Noch keine Ereignisse.',
  contactSupport:'Support kontaktieren',supportNote:'Problem mit Porträts, Zahlung oder Download? Ticket öffnen, Antwort per E-Mail.',
  ticketSent:'✓ Ticket gesendet',ticketRef:'Referenz {ref}… — Antwort an {email}.',sendAnother:'Weiteres senden',subject:'Betreff',subjectPh:'z.B. Meine Porträts sehen nicht wie ich aus',
  orderId:'Bestell-ID',copy:'Kopieren',copied:'Kopiert ✓',optional:'(optional)',orderIdPh:'Aus deinem Bestelllink, falls vorhanden',message:'Nachricht',messagePh:'Was ist passiert? Was hast du erwartet?',
  sending:'Senden…',sendTicket:'Support-Ticket senden',sendingTicket:'Ticket wird gesendet…',loadingTickets:'Tickets werden geladen…',yourTickets:'Deine Tickets',
  notFound:'Seite nicht gefunden',notFoundNote:'Dieser Link existiert nicht — deine Porträts vielleicht schon.',privacyTitle:'Datenschutzerklärung',termsTitle:'Nutzungsbedingungen',
},
};
