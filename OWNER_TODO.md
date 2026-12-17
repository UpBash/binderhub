# Λίστα ρυθμίσεων του ιδιοκτήτη

Όσα πρέπει να κάνεις εσύ, με τη σειρά. Οι οδηγίες βήμα προς βήμα είναι στο `README.md` (η ενότητα σε κάθε σημείο).
Το Claude μπορεί να σε καθοδηγήσει κλικ προς κλικ σε οποιοδήποτε από αυτά.

**Ποτέ μη γράψεις σε chat, issue ή σε αυτό το αρχείο κωδικούς ή κλειδιά** (service_role key, κωδικό βάσης, Resend API key, Stripe secret).
Μπαίνουν μόνο στα σημεία του Supabase / GitHub που λέει κάθε βήμα.

## 1. Τώρα (χωρίς αυτά δεν δουλεύουν φωτογραφίες, dashboard, email ειδοποιήσεων)

- [ ] **Ενημέρωση βάσης.** Supabase → SQL Editor → New query → επικόλληση όλου του `binderhub_setup.sql` → Run.
      Τρέχει ξανά χωρίς πρόβλημα όσες φορές χρειαστεί. Φτιάχνει: πίνακα διαχειριστών, φωτογραφίες αγγελιών
      (bucket `listing-photos`), ρυθμίσεις email, μηνύματα παραγγελιών, προσφορές τιμής, ακόλουθους καταστημάτων, λειτουργία διακοπών, αιτήματα υποστήριξης, αριθμούς αποστολής, σήμα «Στέλνει γρήγορα», διευθύνσεις, τιμολόγια, προβλήματα παραγγελιών, 1η έκδοση/υπογεγραμμένη/τροποποιημένη και εβδομαδιαίο email.
      **Ξανατρέξ' το τώρα:** χωρίς αυτό τα κουμπιά «Μήνυμα», «Κάνε προσφορά», «Ακολούθησε», «Επικοινωνία με υποστήριξη» και η λειτουργία διακοπών στο σάιτ βγάζουν σφάλμα, και ο αριθμός αποστολής δεν αποθηκεύεται (η αποστολή σημειώνεται κανονικά).
      Μετά τον 8ο γύρο: χωρίς την ενημέρωση οι αγορές δουλεύουν, αλλά διευθύνσεις, τιμολόγια, «Αναφορά προβλήματος», 1η έκδοση/υπογεγραμμένη/τροποποιημένη και εβδομαδιαίο email γράφουν «μετά την επόμενη ενημέρωση».
      Μετά τον 9ο γύρο: χωρίς την ενημέρωση δεν δουλεύουν το «ένα δέμα ανά πωλητή», η αποστολή με παρακολούθηση πάνω από €25, οι αξιολογήσεις αγοραστών, το μπλοκάρισμα, οι αναφορές αγγελιών, οι αποθηκευμένες αναζητήσεις και η σύνδεση δύο βημάτων. Η σύνδεση δύο βημάτων (TOTP) είναι ήδη ενεργή στο Supabase Auth από προεπιλογή.
      Αν έχεις ήδη στήσει τις functions `mail` και `pay`, κάνε τους ξανά deploy (README: «Emails», «Payments»).
      - Προαιρετικά, για να γίνεται μόνο του από εδώ και πέρα: GitHub → Settings → Secrets and variables → Actions →
        New repository secret `SUPABASE_DB_URL` (README: «Database changes apply by themselves»).
      - Αν βγάλει προειδοποίηση για το «Listing photos», φτιάξε το bucket με το χέρι (README: «Listing photos»).
- [ ] **Γίνε διαχειριστής** (για το Dashboard στο Λογαριασμός → Εργαλεία πωλητή). SQL Editor, με το δικό σου email:
      ```sql
      insert into public.admins (user_id) select id from auth.users where email = 'TO-EMAIL-SOU' on conflict do nothing;
      ```

## 2. Όταν έχεις 15 λεπτά

- [ ] **Email από binderhub.eu** (επιβεβαίωση εγγραφής κλπ., όχι από τη διεύθυνση του Supabase):
      Resend → επιβεβαίωση domain με τις εγγραφές DNS → Supabase → Authentication → Emails → SMTP Settings,
      και τα πρότυπα από τον φάκελο `supabase/email/`. README: «Emails from binderhub.eu».
- [ ] **Email για ειδοποιήσεις τιμής και παραγγελίες** (χρειάζεται το προηγούμενο domain στο Resend):
      1. Resend → API key (Sending access).
      2. Supabase → Edge Functions → Secrets: `RESEND_API_KEY`, `SITE_URL` = `https://www.binderhub.eu/`, `CRON_SECRET` (ένα μεγάλο τυχαίο κείμενο).
      3. Deploy της function `mail` (Edge Functions → Deploy a new function → Via Editor, όνομα `mail`, χωρίς «Verify JWT»).
      4. SQL Editor: το `cron.schedule('bh-mail', …)` από το README.
      4β. Για το εβδομαδιαίο email: ξανά deploy της `mail` και το `cron.schedule('bh-digest', …)` από το README («Addresses, labels, invoices…»).
      5. Πες στο Claude να βάλει `emails: true` στο `config.js`.
      README: «Price alerts and emails».
- [ ] **Μετρήσεις επισκεψιμότητας**: Cloudflare → Web Analytics → Add a site → δώσε στο Claude το token
      (είναι δημόσιο, επιτρέπεται στο chat). Μπαίνει στο `cfAnalyticsToken`.
- [ ] **Στοιχεία επικοινωνίας / Imprint**: δώσε στο Claude όνομα επιχείρησης, διεύθυνση, email επικοινωνίας, ΑΦΜ/VAT
      όσα θέλεις να φαίνονται δημόσια (μπαίνουν στο `site` του `config.js`).
- [ ] **Σύνδεση με Google / Facebook** (προαιρετικό): README: «Google and Facebook sign-in».

## 3. Αργότερα (σε αναμονή, με δική σου απόφαση)

- [ ] **Όνομα**: κατοχύρωση domain για το Cardstoa και μετονομασία παντού (το κάνει το Claude μόλις έχεις το domain).
- [ ] **Πληρωμές με κάρτα (Stripe Connect)**: λογαριασμός Stripe, μετά README: «Payments (Stripe Connect)».
      Πριν από πραγματικές πληρωμές: έλεγχος όρων/επιστροφών από νομικό, DAC7 για πωλητές με πολλές πωλήσεις.
      Μοντέλο εσόδων (όπως το Cardmarket): προμήθεια από τον πωλητή σε κάθε πώληση, όχι διαφημίσεις, δωρεάν για αγοραστές.
      Το Cardmarket παίρνει περίπου 5% (λιγότερο για μεγάλους πωλητές). Εμείς: `PLATFORM_FEE_PERCENT` (τώρα 3%),
      πάνω από τη χρέωση της Stripe. Ιδέα: 0% για τους πρώτους πωλητές ή μήνες, για να έρθουν από το Cardmarket.
- [ ] **Εύρεση από Google (SEO)**: σελίδα για κάθε κάρτα και σετ + sitemap (το φτιάχνει το Claude όταν το ζητήσεις).
- [ ] **Έλεγχος μεταφράσεων** από άτομα που μιλούν τη γλώσσα (DE, FR, IT, ES).

## Εφαρμογές Android και iPhone (για αργότερα)
- [ ] **Δοκιμή στο Android:** από το κινητό άνοιξε https://github.com/nikolasrenaki-create/binderhub/releases/tag/app-latest → κατέβασε το `Binderhub-android.apk` → άνοιξέ το (επίτρεψε την εγκατάσταση από τον browser όταν ρωτήσει).
- [ ] **Google Play:** λογαριασμός developer (25 $ μία φορά). Μετά φτιάχνω υπογεγραμμένη έκδοση για το Play.
- [ ] **App Store:** Apple Developer (99 $/χρόνο). Χωρίς αυτόν η έκδοση iPhone τρέχει μόνο στον προσομοιωτή.
- [ ] **Όνομα:** κλείσε το τελικό όνομα (Cardstoa;) πριν την πρώτη δημοσίευση στα stores.
