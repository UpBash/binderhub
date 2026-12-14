/* Connect Binderhouse to its Supabase project.
   Supabase dashboard -> Project Settings -> API: copy the Project URL and the anon public key here.
   The anon key is meant to be public: the database's row level security rules protect the data.
   Leave both empty to run in demo mode, where accounts are kept in each visitor's browser only. */
window.BH_CONFIG = {
  supabaseUrl: '',
  supabaseAnonKey: '',
  // Sign-in buttons to show. Switch each one on in Supabase first: Authentication -> Sign In / Providers.
  providers: ['google', 'facebook'],
  // Seller API address, if you put it behind your own domain. Empty: <supabaseUrl>/functions/v1/api/v1
  apiUrl: ''
};
