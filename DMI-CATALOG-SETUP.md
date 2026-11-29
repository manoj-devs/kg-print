# DMI Print — document library (catalog) feature

This is your KG Print system, rebuilt for DMI, **plus** a new document library:
the owner stocks documents (organised Year → Subject → Document); faculty/students
browse them, pick what they want, the price is worked out automatically, and they
pay/collect exactly like before. They can also still upload their own files — both
kinds go in the same order.

## What's new (files)
- `supabase/catalog.sql` — the new database piece (run it once, see below)
- `docs-owner.js` — the owner's "📚 Documents" screen
- `docs-student.js` — the student's "College documents" picker
- small edits to `app.js`, `owner.js`, `job.js`, `index.html`, `owner.html`, CSS

## Deploy (once)
1. Make a **new Supabase project** for DMI (don't reuse the KG one). Put its URL and
   **anon/publishable** key into `config.js`. Never use the service_role/secret key.
2. In that project's **SQL Editor**, run **`supabase/schema.sql`** first (the base
   system), then **`supabase/catalog.sql`** (the library). Re-running them is safe.
   (Set up Google login + the keep-alive cron exactly as you did for KG.)
3. Upload all the website files to your DMI GitHub Pages repo.
4. Open the owner page, sign in with the shop's Google account, open **⚙ Settings**
   and set the shop name, UPI ID, payee name and rates.

## How the owner stocks documents
Owner dashboard → **📚 Documents** tab → **+ Add document**:
- choose the PDF (its page count is read automatically),
- set **Year**, **Subject** and the **name students will see**,
- optionally allow colour, or set a **fixed price per copy** (blank = charge per page).
Use **Hide** to take a document off the student list without losing it; **Delete**
removes the file for good.

## How it stays safe
- The document files sit in a **private bucket only the owner can open** — students
  only ever see the name and page count, never the file.
- The **price is always worked out on the server** from the real page count, so it
  can't be changed in the browser.
- When an order is collected, the student's uploads and the payment screenshot are
  deleted automatically — but the **library documents are kept** (they're reused for
  every order).

## Still to brand for DMI
Shop name, UPI ID and rates are set in **⚙ Settings**. The token prefix is **DMI-**
by default (change it with `update public.settings set token_prefix='...'`). The
SEO text in `index.html`, `robots.txt` and `sitemap.xml` still mentions the KG shop
and the KG GitHub address — update those to DMI's name and web address.
