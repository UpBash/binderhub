/* Connect Binderhub to its Supabase project.
   Supabase dashboard -> Project Settings -> API: copy the Project URL and the anon public key here.
   The anon key is meant to be public: the database's row level security rules protect the data.
   Leave both empty to run in demo mode, where accounts are kept in each visitor's browser only. */
window.BH_CONFIG = {
  supabaseUrl: 'https://ucqrqqaydvlsmmgatpwd.supabase.co',
  supabaseAnonKey: 'sb_publishable_WieW5-0Y4qaCAX8p2Q-eQg_3H7LA3eK',
  // Sign-in buttons to show. Switch each one on in Supabase first: Authentication -> Sign In / Providers.
  providers: ['google', 'facebook'],
  // Seller API address, if you put it behind your own domain. Empty: <supabaseUrl>/functions/v1/api/v1
  apiUrl: '',
  // Card payments with Stripe Connect (README: "Payments"). Turn on after deploying the pay function,
  // and also run in the SQL editor: update app_settings set payments_required = true;
  payments: false,
  // Emails for price alerts and orders (README: "Price alerts and emails"). Turn on after deploying the mail
  // function: it shows the email settings under Account -> Settings.
  emails: false,
  // Shown to sellers; keep it the same as the pay function's PLATFORM_FEE_PERCENT secret
  feePercent: 3,
  // Payments service address, if you put it behind your own domain. Empty: <supabaseUrl>/functions/v1/pay
  payUrl: '',
  // Cloudflare Web Analytics token (Cloudflare dashboard -> Web Analytics -> Add a site -> the token in the snippet).
  // Public by design. Empty: no visitor counting.
  cfAnalyticsToken: '',
  // Shown on the Contact and Imprint pages. All public: only fill in what you want everyone to see.
  site: { operator: '', address: '', email: '', vat: '' }
};

// Raw previews and local checkouts must never default to the live database.
if (!['www.binderhub.eu','binderhub.eu','binderhub.pages.dev','upbash.github.io'].includes(window.location.hostname)) {
  Object.assign(window.BH_CONFIG, {
    supabaseUrl:'', supabaseAnonKey:'', providers:[], apiUrl:'', payUrl:'',
    payments:false, emails:false, cfAnalyticsToken:'', environment:'demo'
  });
}
