// Binderhub emails: sends the bell's notifications (wishlist price alerts, order news) by email.
//
// POST /mail/run, called every few minutes by pg_cron with the header x-cron-secret.
// POST /mail/digest, called every hour or so: the weekly email, once a week per member (see digest_claim).
// The database decides what to send (mail_claim: one row per member, in the member's language, only the kinds
// they want); this file writes the email and hands it to Resend. A send that fails is released for the next run.

type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;
type Env = (name: string) => string | undefined;
type Item = { kind: string; title: string; body: string | null; link: string | null };

const LANGS = ['en', 'de', 'fr', 'it', 'es', 'el'] as const;
type Lang = typeof LANGS[number];

// the same words the site uses (i18n/*.json), so an email reads like the bell
const T: Record<Lang, Record<string, string>> = {
  en: {
    cards: '{0} cards', 'Problem reported': 'Problem reported',
    'Refund agreed': 'Refund agreed',
    'Refund refused': 'Refund refused',
    'Problem sent to Binderhub': 'Problem sent to Binderhub',
    'Problem closed': 'Problem closed',
    'Decision': 'Decision',
    'Refund': 'Refund',
    'problem': 'Problem with an order',
    'dsub': 'Your week on {A}',
    'dwish': 'On your wishlist',
    'dwishn': '{0} cards you want are for sale',
    'from': 'from {0}',
    'dshops': 'Shops you follow',
    'dsales': 'Your sales this week',
    'dsale': '{0} orders · {1} cards · {2}',
    'dsale1': '1 order · {1} cards · {2}',
    'dship': '{0} parcels to send',
    'dship1': '1 parcel to send',
    'doffers': '{0} offers wait for your answer',
    'doffer1': '1 offer waits for your answer',
    'rising': 'See what is rising this week',
    'dwhy': 'You get this email once a week. Turn it off in Account → Settings.',
    'Tracking added': 'Tracking added', Tracking: 'Tracking',
    Support: 'Support', not_arrived: 'Not arrived', wrong_card: 'Wrong card', condition: 'Condition', payment: 'Payment', other: 'Other',
    found: 'Found for “{A}”: {B}', reported: 'Listing reported', removed: 'Listing removed',
    fol1: '{A} listed a new card', foln: '{A} listed {0} new cards',
    msg: 'Message from {A}', Offer: 'Offer', 'Offer accepted': 'Offer accepted', 'Offer declined': 'Offer declined', each: '{0} each', asking: 'asking {0}', within: 'buy within 48 hours',
    sale: '{A} is for sale', 'New order': 'New order', 'On its way': 'On its way', 'Ready for pickup': 'Ready for pickup', Delivered: 'Delivered', Cancelled: 'Cancelled',
    Order: 'Order #{0}', many: '{0} new notifications', hi: 'Hi {A},', open: 'Open',
    why: 'You get these emails for your wishlist, orders, offers, messages and the shops you follow. Choose which ones in Account → Settings.',
    settings: 'Email settings',
  },
  de: {
    cards: '{0} Karten', 'Problem reported': 'Problem gemeldet',
    'Refund agreed': 'Erstattung zugestimmt',
    'Refund refused': 'Erstattung abgelehnt',
    'Problem sent to Binderhub': 'Problem an Binderhub übergeben',
    'Problem closed': 'Problem geschlossen',
    'Decision': 'Entscheidung',
    'Refund': 'Erstattung',
    'problem': 'Problem mit einer Bestellung',
    'dsub': 'Deine Woche auf {A}',
    'dwish': 'Auf deiner Wunschliste',
    'dwishn': '{0} gewünschte Karten sind zu verkaufen',
    'from': 'ab {0}',
    'dshops': 'Shops, denen du folgst',
    'dsales': 'Deine Verkäufe diese Woche',
    'dsale': '{0} Bestellungen · {1} Karten · {2}',
    'dsale1': '1 Bestellung · {1} Karten · {2}',
    'dship': '{0} Pakete zu versenden',
    'dship1': '1 Paket zu versenden',
    'doffers': '{0} Angebote warten auf deine Antwort',
    'doffer1': '1 Angebot wartet auf deine Antwort',
    'rising': 'Sieh dir an, was diese Woche steigt',
    'dwhy': 'Du bekommst diese E-Mail einmal pro Woche. Abschalten unter Konto → Einstellungen.',
    'Tracking added': 'Sendungsnummer hinzugefügt', Tracking: 'Sendungsnummer',
    Support: 'Support', not_arrived: 'Nicht angekommen', wrong_card: 'Falsche Karte', condition: 'Zustand', payment: 'Zahlung', other: 'Sonstiges',
    found: 'Gefunden für „{A}“: {B}', reported: 'Angebot gemeldet', removed: 'Angebot entfernt',
    fol1: '{A} hat eine neue Karte eingestellt', foln: '{A} hat {0} neue Karten eingestellt',
    msg: 'Nachricht von {A}', Offer: 'Angebot', 'Offer accepted': 'Angebot angenommen', 'Offer declined': 'Angebot abgelehnt', each: '{0} pro Stück', asking: 'verlangt {0}', within: 'innerhalb von 48 Stunden kaufen',
    sale: '{A} ist zu verkaufen', 'New order': 'Neue Bestellung', 'On its way': 'Unterwegs', 'Ready for pickup': 'Abholbereit', Delivered: 'Zugestellt', Cancelled: 'Storniert',
    Order: 'Bestellung #{0}', many: '{0} neue Benachrichtigungen', hi: 'Hallo {A},', open: 'Öffnen',
    why: 'Du bekommst diese E-Mails zu deiner Wunschliste, Bestellungen, Angeboten, Nachrichten und Shops, denen du folgst. Welche, wählst du unter Konto → Einstellungen.',
    settings: 'E-Mail-Einstellungen',
  },
  fr: {
    cards: '{0} cartes', 'Problem reported': 'Problème signalé',
    'Refund agreed': 'Remboursement accepté',
    'Refund refused': 'Remboursement refusé',
    'Problem sent to Binderhub': 'Problème transmis à Binderhub',
    'Problem closed': 'Problème clos',
    'Decision': 'Décision',
    'Refund': 'Remboursement',
    'problem': 'Problème avec une commande',
    'dsub': 'Votre semaine sur {A}',
    'dwish': 'Sur votre liste de souhaits',
    'dwishn': '{0} cartes que vous cherchez sont en vente',
    'from': 'dès {0}',
    'dshops': 'Boutiques suivies',
    'dsales': 'Vos ventes de la semaine',
    'dsale': '{0} commandes · {1} cartes · {2}',
    'dsale1': '1 commande · {1} cartes · {2}',
    'dship': '{0} colis à envoyer',
    'dship1': '1 colis à envoyer',
    'doffers': '{0} offres attendent votre réponse',
    'doffer1': '1 offre attend votre réponse',
    'rising': 'Voir ce qui monte cette semaine',
    'dwhy': 'Vous recevez cet e-mail une fois par semaine. Désactivez-le dans Compte → Paramètres.',
    'Tracking added': 'Numéro de suivi ajouté', Tracking: 'Suivi',
    Support: 'Assistance', not_arrived: 'Non reçu', wrong_card: 'Mauvaise carte', condition: 'État', payment: 'Paiement', other: 'Autre',
    found: 'Trouvé pour « {A} » : {B}', reported: 'Annonce signalée', removed: 'Annonce retirée',
    fol1: '{A} a mis en vente une nouvelle carte', foln: '{A} a mis en vente {0} nouvelles cartes',
    msg: 'Message de {A}', Offer: 'Offre', 'Offer accepted': 'Offre acceptée', 'Offer declined': 'Offre refusée', each: '{0} l’unité', asking: 'demandé {0}', within: 'à acheter sous 48 heures',
    sale: '{A} est en vente', 'New order': 'Nouvelle commande', 'On its way': 'En route', 'Ready for pickup': 'Prête à être retirée', Delivered: 'Livrée', Cancelled: 'Annulée',
    Order: 'Commande n° {0}', many: '{0} nouvelles notifications', hi: 'Bonjour {A},', open: 'Ouvrir',
    why: 'Vous recevez ces e-mails pour votre liste de souhaits, vos commandes, offres, messages et les boutiques que vous suivez. Choisissez lesquels dans Compte → Paramètres.',
    settings: 'Paramètres e-mail',
  },
  it: {
    cards: '{0} carte', 'Problem reported': 'Problema segnalato',
    'Refund agreed': 'Rimborso accettato',
    'Refund refused': 'Rimborso rifiutato',
    'Problem sent to Binderhub': 'Problema inviato a Binderhub',
    'Problem closed': 'Problema chiuso',
    'Decision': 'Decisione',
    'Refund': 'Rimborso',
    'problem': 'Problema con un ordine',
    'dsub': 'La tua settimana su {A}',
    'dwish': 'Nella tua lista desideri',
    'dwishn': '{0} carte che cerchi sono in vendita',
    'from': 'da {0}',
    'dshops': 'Negozi che segui',
    'dsales': 'Le tue vendite della settimana',
    'dsale': '{0} ordini · {1} carte · {2}',
    'dsale1': '1 ordine · {1} carte · {2}',
    'dship': '{0} pacchi da spedire',
    'dship1': '1 pacco da spedire',
    'doffers': '{0} offerte aspettano la tua risposta',
    'doffer1': '1 offerta aspetta la tua risposta',
    'rising': 'Guarda cosa sale questa settimana',
    'dwhy': 'Ricevi questa e-mail una volta a settimana. Disattivala in Account → Impostazioni.',
    'Tracking added': 'Codice di tracciamento aggiunto', Tracking: 'Tracciamento',
    Support: 'Assistenza', not_arrived: 'Non arrivato', wrong_card: 'Carta sbagliata', condition: 'Condizione', payment: 'Pagamento', other: 'Altro',
    found: 'Trovato per “{A}”: {B}', reported: 'Annuncio segnalato', removed: 'Annuncio rimosso',
    fol1: '{A} ha messo in vendita una nuova carta', foln: '{A} ha messo in vendita {0} nuove carte',
    msg: 'Messaggio da {A}', Offer: 'Offerta', 'Offer accepted': 'Offerta accettata', 'Offer declined': 'Offerta rifiutata', each: '{0} l’una', asking: 'richiesti {0}', within: 'acquista entro 48 ore',
    sale: '{A} è in vendita', 'New order': 'Nuovo ordine', 'On its way': 'In viaggio', 'Ready for pickup': 'Pronto per il ritiro', Delivered: 'Consegnato', Cancelled: 'Annullato',
    Order: 'Ordine n. {0}', many: '{0} nuove notifiche', hi: 'Ciao {A},', open: 'Apri',
    why: 'Ricevi queste e-mail per la tua lista desideri, ordini, offerte, messaggi e i negozi che segui. Scegli quali in Account → Impostazioni.',
    settings: 'Impostazioni e-mail',
  },
  es: {
    cards: '{0} cartas', 'Problem reported': 'Problema notificado',
    'Refund agreed': 'Reembolso aceptado',
    'Refund refused': 'Reembolso rechazado',
    'Problem sent to Binderhub': 'Problema enviado a Binderhub',
    'Problem closed': 'Problema cerrado',
    'Decision': 'Decisión',
    'Refund': 'Reembolso',
    'problem': 'Problema con un pedido',
    'dsub': 'Tu semana en {A}',
    'dwish': 'En tu lista de deseos',
    'dwishn': '{0} cartas que buscas están a la venta',
    'from': 'desde {0}',
    'dshops': 'Tiendas que sigues',
    'dsales': 'Tus ventas de esta semana',
    'dsale': '{0} pedidos · {1} cartas · {2}',
    'dsale1': '1 pedido · {1} cartas · {2}',
    'dship': '{0} paquetes por enviar',
    'dship1': '1 paquete por enviar',
    'doffers': '{0} ofertas esperan tu respuesta',
    'doffer1': '1 oferta espera tu respuesta',
    'rising': 'Mira lo que sube esta semana',
    'dwhy': 'Recibes este correo una vez a la semana. Desactívalo en Cuenta → Ajustes.',
    'Tracking added': 'Número de seguimiento añadido', Tracking: 'Seguimiento',
    Support: 'Soporte', not_arrived: 'No ha llegado', wrong_card: 'Carta equivocada', condition: 'Estado', payment: 'Pago', other: 'Otro',
    found: 'Encontrado para «{A}»: {B}', reported: 'Anuncio denunciado', removed: 'Anuncio retirado',
    fol1: '{A} ha puesto a la venta una carta nueva', foln: '{A} ha puesto a la venta {0} cartas nuevas',
    msg: 'Mensaje de {A}', Offer: 'Oferta', 'Offer accepted': 'Oferta aceptada', 'Offer declined': 'Oferta rechazada', each: '{0} cada una', asking: 'pide {0}', within: 'compra en 48 horas',
    sale: '{A} está a la venta', 'New order': 'Nuevo pedido', 'On its way': 'En camino', 'Ready for pickup': 'Listo para recoger', Delivered: 'Entregado', Cancelled: 'Cancelado',
    Order: 'Pedido n.º {0}', many: '{0} notificaciones nuevas', hi: 'Hola, {A}:', open: 'Abrir',
    why: 'Recibes estos correos por tu lista de deseos, pedidos, ofertas, mensajes y las tiendas que sigues. Elige cuáles en Cuenta → Ajustes.',
    settings: 'Ajustes de correo',
  },
  el: {
    cards: '{0} κάρτες', 'Problem reported': 'Αναφέρθηκε πρόβλημα',
    'Refund agreed': 'Η επιστροφή χρημάτων εγκρίθηκε',
    'Refund refused': 'Η επιστροφή χρημάτων απορρίφθηκε',
    'Problem sent to Binderhub': 'Το πρόβλημα στάλθηκε στο Binderhub',
    'Problem closed': 'Το πρόβλημα έκλεισε',
    'Decision': 'Απόφαση',
    'Refund': 'Επιστροφή χρημάτων',
    'problem': 'Πρόβλημα με παραγγελία',
    'dsub': 'Η εβδομάδα σου στο {A}',
    'dwish': 'Στη λίστα επιθυμιών σου',
    'dwishn': '{0} κάρτες που θέλεις πωλούνται',
    'from': 'από {0}',
    'dshops': 'Καταστήματα που ακολουθείς',
    'dsales': 'Οι πωλήσεις σου αυτή την εβδομάδα',
    'dsale': '{0} παραγγελίες · {1} κάρτες · {2}',
    'dsale1': '1 παραγγελία · {1} κάρτες · {2}',
    'dship': '{0} δέματα για αποστολή',
    'dship1': '1 δέμα για αποστολή',
    'doffers': '{0} προσφορές περιμένουν απάντηση',
    'doffer1': '1 προσφορά περιμένει απάντηση',
    'rising': 'Δες τι ανεβαίνει αυτή την εβδομάδα',
    'dwhy': 'Λαμβάνεις αυτό το email μία φορά την εβδομάδα. Απενεργοποίησέ το στο Λογαριασμός → Ρυθμίσεις.',
    'Tracking added': 'Προστέθηκε αριθμός αποστολής', Tracking: 'Αριθμός αποστολής',
    Support: 'Υποστήριξη', not_arrived: 'Δεν έφτασε', wrong_card: 'Λάθος κάρτα', condition: 'Κατάσταση', payment: 'Πληρωμή', other: 'Άλλο',
    found: 'Βρέθηκε για «{A}»: {B}', reported: 'Αναφορά αγγελίας', removed: 'Η αγγελία αφαιρέθηκε',
    fol1: 'Νέα κάρτα από {A}', foln: '{0} νέες κάρτες από {A}',
    msg: 'Μήνυμα από {A}', Offer: 'Προσφορά', 'Offer accepted': 'Η προσφορά έγινε δεκτή', 'Offer declined': 'Η προσφορά απορρίφθηκε', each: '{0} το τεμάχιο', asking: 'ζητά {0}', within: 'αγόρασε μέσα σε 48 ώρες',
    sale: 'Το {A} πωλείται', 'New order': 'Νέα παραγγελία', 'On its way': 'Καθ’ οδόν', 'Ready for pickup': 'Έτοιμο για παραλαβή', Delivered: 'Παραδόθηκε', Cancelled: 'Ακυρώθηκε',
    Order: 'Παραγγελία #{0}', many: '{0} νέες ειδοποιήσεις', hi: 'Γεια σου {A},', open: 'Άνοιγμα',
    why: 'Λαμβάνεις αυτά τα email για τη λίστα επιθυμιών, τις παραγγελίες, τις προσφορές, τα μηνύματα και τα καταστήματα που ακολουθείς. Διάλεξε ποια στο Λογαριασμός → Ρυθμίσεις.',
    settings: 'Ρυθμίσεις email',
  },
};
const fill = (s: string, a: Record<string, string | number>) => s.replace(/\{(\w)\}/g, (m, k) => k in a ? String(a[k]) : m);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// one notification, in the member's language
export function line(it: Item, lang: Lang, site: string): { title: string; body: string; url: string } {
  const t = T[lang];
  let title = it.title, body = it.body || '';
  if (it.kind === 'wish') {
    const m = /^(.*) is for sale$/.exec(title);
    if (m) title = fill(t.sale, { A: m[1] });
    body = body.replace(/ at (€[\d.,]+)/, ' · $1');
  } else if (it.kind === 'order') {
    const m = /^(New order|On its way|Ready for pickup|Delivered|Cancelled|Tracking added|Problem reported|Refund agreed|Refund refused|Problem sent to Binderhub|Problem closed|Decision): (.*)$/.exec(title);
    if (m) title = t[m[1]] + ': ' + m[2].replace(/^(\d+) cards$/, (_, n) => fill(t.cards, { 0: n }));
    body = body.replace(/^Order #(\d+)/, (_, n) => fill(t.Order, { 0: n })).replace(/ · Tracking (\S+)/, (_, n) => ' · ' + t.Tracking + ' ' + n)
      .replace(/ · Refund (€[\d.,]+)/, (_, a) => ' · ' + t.Refund + ' ' + a);
  } else if (it.kind === 'message') {
    const m = /^Message from (.*)$/.exec(title);
    if (m) title = fill(t.msg, { A: m[1] });
  } else if (it.kind === 'support') {
    const keys: Record<string, string> = { 'Not arrived': 'not_arrived', 'Wrong card': 'wrong_card', Condition: 'condition', Payment: 'payment', Other: 'other', 'Problem with an order': 'problem', 'Listing reported': 'reported' };
    const m = /^Support: (.*)$/.exec(title), rm = /^Listing removed: (.*)$/.exec(title);
    if (m) title = t.Support + ': ' + (keys[m[1]] ? t[keys[m[1]]] : m[1]);
    else if (rm) title = t.removed + ': ' + rm[1];
    body = body.replace(/ · Order #(\d+)/, (_, n) => ' · ' + fill(t.Order, { 0: n })).replace(/ · Refund (€[\d.,]+)/, (_, a) => ' · ' + t.Refund + ' ' + a);
  } else if (it.kind === 'search') {
    const m = /^Found for "(.*)": (.*)$/.exec(title);
    if (m) title = fill(t.found, { A: m[1], B: m[2] });
    body = body.replace(/ at (€[\d.,]+)/, ' · $1');
  } else if (it.kind === 'follow') {
    const m = /^(.*) listed (a|\d+) new cards?$/.exec(title);
    if (m) title = m[2] === 'a' ? fill(t.fol1, { A: m[1] }) : fill(t.foln, { A: m[1], 0: m[2] });
  } else if (it.kind === 'offer') {
    const m = /^(Offer accepted|Offer declined|Offer): (.*)$/.exec(title);
    if (m) title = t[m[1]] + ': ' + m[2];
    body = body.replace(/^(€[\d.,]+) each/, (_, p) => fill(t.each, { 0: p })).replace(/asking (€[\d.,]+)/, (_, p) => fill(t.asking, { 0: p }))
      .replace('buy within 48 hours', t.within);
  }
  const l = it.link || '';
  const url = l.startsWith('card:')
    ? site + '#card/' + l.slice(5).split('|')[0] + '/' + encodeURIComponent(l.slice(5).split('|').slice(1).join('|'))
    : site + (l ? '#' + l.replace(/^#/, '') : '');
  return { title, body, url };
}

export function compose(r: { username: string; lang: string; items: Item[] }, site: string, name: string) {
  const lang = (LANGS as readonly string[]).includes(r.lang) ? r.lang as Lang : 'en';
  const t = T[lang], ls = r.items.map((it) => line(it, lang, site));
  const subject = ls.length === 1 ? ls[0].title : fill(t.many, { 0: ls.length });
  const settings = site + '#account/settings';
  const rows = ls.map((x) => `<tr><td style="padding:12px 0;border-top:1px solid #e4e4e7"><a href="${esc(x.url)}" style="color:#111;font-weight:600;font-size:15px;text-decoration:none">${esc(x.title)}</a>${x.body ? `<div style="font-size:14px;color:#52525b;margin-top:3px">${esc(x.body)}</div>` : ''}</td><td style="padding:12px 0 12px 12px;border-top:1px solid #e4e4e7;text-align:right;white-space:nowrap"><a href="${esc(x.url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:600;font-size:13px;padding:7px 14px;border-radius:8px">${esc(t.open)}</a></td></tr>`).join('');
  const html = `<!doctype html>
<html lang="${lang}"><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:14px;padding:28px 28px 16px">
<tr><td colspan="2" style="font-size:18px;font-weight:700;padding-bottom:20px"><span style="display:inline-block;width:12px;height:16px;background:#e11d1d;border-radius:3px;vertical-align:-2px;margin-right:8px"></span>${esc(name)}</td></tr>
<tr><td colspan="2" style="font-size:15px;color:#3f3f46;padding-bottom:8px">${esc(fill(t.hi, { A: r.username }))}</td></tr>
${rows}
</table>
<p style="font-size:12px;line-height:1.5;color:#a1a1aa;margin:16px auto 0;max-width:480px">${esc(t.why)} <a href="${esc(settings)}" style="color:#71717a">${esc(t.settings)}</a></p>
</td></tr></table></body></html>`;
  const text = [fill(t.hi, { A: r.username }), '', ...ls.flatMap((x) => [x.title, ...(x.body ? [x.body] : []), x.url, '']), t.why, settings].join('\n');
  return { subject, html, text };
}

// the weekly email (digest_claim in schema.sql): wishlist cards newly for sale, followed shops, and a seller's week
type Digest = { wish?: { game: string; card_key: string; card_name: string; set_name?: string; price: number; n: number }[]; wish_total?: number;
  shops?: { username: string; n: number }[]; sales?: { orders: number; cards: number; amount: number }; to_ship?: number; offers?: number };
const euro = (n: number) => '€' + Number(n).toFixed(2);
export function composeDigest(r: { username: string; lang: string; data: Digest }, site: string, name: string) {
  const lang = (LANGS as readonly string[]).includes(r.lang) ? r.lang as Lang : 'en';
  const t = T[lang], d = r.data, sec: { head: string; rows: { title: string; body?: string; url: string }[] }[] = [];
  if (d.wish && d.wish.length) sec.push({ head: t.dwish + ' · ' + fill(t.dwishn, { 0: d.wish_total ?? d.wish.length }), rows: d.wish.map((w) => ({
    title: w.card_name, body: [w.set_name, fill(t.from, { 0: euro(w.price) })].filter(Boolean).join(' · '),
    url: site + '#card/' + w.game + '/' + encodeURIComponent(w.card_key) })) });
  if (d.shops && d.shops.length) sec.push({ head: t.dshops, rows: d.shops.map((x) => ({ title: fill(x.n === 1 ? t.fol1 : t.foln, { A: x.username, 0: x.n }), url: site + '#seller/' + encodeURIComponent(x.username) })) });
  const sell: { title: string; url: string }[] = [];
  if (d.sales) sell.push({ title: fill(d.sales.orders === 1 ? t.dsale1 : t.dsale, { 0: d.sales.orders, 1: d.sales.cards, 2: euro(d.sales.amount) }), url: site + '#stats' });
  if (d.to_ship) sell.push({ title: fill(d.to_ship === 1 ? t.dship1 : t.dship, { 0: d.to_ship }), url: site + '#orders' });
  if (d.offers) sell.push({ title: fill(d.offers === 1 ? t.doffer1 : t.doffers, { 0: d.offers }), url: site + '#account/offers' });
  if (sell.length) sec.push({ head: t.dsales, rows: sell });
  const subject = fill(t.dsub, { A: name }), settings = site + '#account/settings', rising = site + '#cards/rising';
  const row = (x: { title: string; body?: string; url: string }) => `<tr><td style="padding:10px 0;border-top:1px solid #e4e4e7"><a href="${esc(x.url)}" style="color:#111;font-weight:600;font-size:15px;text-decoration:none">${esc(x.title)}</a>${x.body ? `<div style="font-size:14px;color:#52525b;margin-top:3px">${esc(x.body)}</div>` : ''}</td><td style="padding:10px 0 10px 12px;border-top:1px solid #e4e4e7;text-align:right;white-space:nowrap"><a href="${esc(x.url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:600;font-size:13px;padding:7px 14px;border-radius:8px">${esc(t.open)}</a></td></tr>`;
  const html = `<!doctype html>
<html lang="${lang}"><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:14px;padding:28px 28px 16px">
<tr><td colspan="2" style="font-size:18px;font-weight:700;padding-bottom:20px"><span style="display:inline-block;width:12px;height:16px;background:#e11d1d;border-radius:3px;vertical-align:-2px;margin-right:8px"></span>${esc(name)}</td></tr>
<tr><td colspan="2" style="font-size:15px;color:#3f3f46;padding-bottom:4px">${esc(fill(t.hi, { A: r.username }))}</td></tr>
${sec.map((x) => `<tr><td colspan="2" style="font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#71717a;padding:18px 0 6px">${esc(x.head)}</td></tr>${x.rows.map(row).join('')}`).join('\n')}
<tr><td colspan="2" style="padding:18px 0 8px;border-top:1px solid #e4e4e7"><a href="${esc(rising)}" style="color:#e11d1d;font-weight:600;font-size:14px;text-decoration:none">${esc(t.rising)} →</a></td></tr>
</table>
<p style="font-size:12px;line-height:1.5;color:#a1a1aa;margin:16px auto 0;max-width:480px">${esc(t.dwhy)} <a href="${esc(settings)}" style="color:#71717a">${esc(t.settings)}</a></p>
</td></tr></table></body></html>`;
  const text = [fill(t.hi, { A: r.username }), '', ...sec.flatMap((x) => [x.head.toUpperCase(), ...x.rows.flatMap((y) => [y.title, ...(y.body ? [y.body] : []), y.url]), '']), t.rising + ': ' + rising, '', t.dwhy, settings].join('\n');
  return { subject, html, text };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

// constant-time compare, so the secret cannot be guessed byte by byte
function same(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}

export function makeHandler(sql: Sql, env: Env, fetchFn: typeof fetch = fetch) {
  return async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname.replace(/^.*\/mail/, '') || '/';
    if (req.method !== 'POST' || (path !== '/run' && path !== '/digest')) return json(404, { error: 'Not found' });
    const secret = env('CRON_SECRET') || '';
    if (!secret || !same(req.headers.get('x-cron-secret') || '', secret)) return json(401, { error: 'Not allowed' });
    const key = env('RESEND_API_KEY');
    if (!key) return json(503, { error: 'RESEND_API_KEY is not set' });
    const site = (env('SITE_URL') || 'https://www.binderhub.eu/').replace(/\/?$/, '/');
    const name = env('SITE_NAME') || 'Binderhub';
    const from = env('MAIL_FROM') || `${name} <noreply@binderhub.eu>`;
    if (path === '/digest') {
      // members due their weekly email; the database marks them, a failed send is released for the next run
      const due = await sql`select user_id, email, username, lang, data from public.digest_claim(200)`;
      let sent = 0, failed = 0;
      for (const r of due) {
        const m = composeDigest({ username: String(r.username), lang: String(r.lang), data: r.data as Digest }, site, name);
        let ok = false;
        try {
          const res = await fetchFn('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `bh-digest-${r.user_id}-${new Date().toISOString().slice(0, 10)}` },
            body: JSON.stringify({ from, to: [r.email], subject: m.subject, html: m.html, text: m.text }),
          });
          ok = res.ok;
        } catch { ok = false; }
        if (ok) sent++;
        else { failed++; await sql`select public.digest_release(${[String(r.user_id)]}::uuid[])`; }
      }
      return json(200, { sent, failed });
    }
    const rows = await sql`select user_id, email, username, lang, ids, items from public.mail_claim(300)`;
    let sent = 0, failed = 0;
    for (const r of rows) {
      const ids = (r.ids as (number | string)[]).map(Number);
      const m = compose({ username: String(r.username), lang: String(r.lang), items: r.items as Item[] }, site, name);
      let ok = false;
      try {
        const res = await fetchFn('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `bh-mail-${ids[0]}-${ids[ids.length - 1]}-${ids.length}` },
          body: JSON.stringify({ from, to: [r.email], subject: m.subject, html: m.html, text: m.text }),
        });
        ok = res.ok;
      } catch { ok = false; }
      if (ok) sent++;
      else { failed++; await sql`select public.mail_release(${ids}::bigint[])`; }
    }
    return json(200, { sent, failed });
  };
}
