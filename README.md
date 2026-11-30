# RCLD Islampur ERP

Next.js App Router + TypeScript institute ERP using MongoDB/Mongoose.

## Environment and setup
Use Node.js 20.9+. Configure `MONGODB_URI` and `AUTH_SECRET` (at least 32 characters) in `.env.local` or the active deployment environment. Run `npm install` and `npm run dev`.

Create or repair the configured Super Admin using the protected online bootstrap endpoint `POST /api/auth/bootstrap`. Configure `SUPER_ADMIN_NAME`, `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` (minimum 8 characters), and `SUPER_ADMIN_BOOTSTRAP_TOKEN` as temporary deployment environment variables. Send the token as `Authorization: Bearer <token>`. After a successful response, remove all four variables and redeploy immediately. The endpoint refreshes the configured account's password, role and status, and refuses to replace a different Super Admin. For local or server-side setup, `npm run bootstrap:admin` connects to the MongoDB URI in the active environment and performs the same create-or-repair operation.

## Sign-in troubleshooting
Open `/api/health/ready`. A healthy deployment returns HTTP 200 and `status: ready`. If it is not ready, verify MongoDB URI, Atlas network access, database-user permissions and AUTH_SECRET, then redeploy. The sign-in API returns safe diagnostic codes without exposing credentials.

## Brand assets
Upload the institute logo as `public/assets/logo.png`. Add ID-card source template files in `public/assets/`. See [asset instructions](public/assets/README.md). Private student photos and identity documents must not be committed to Git.

## Current features
- Staff authentication foundation and role-aware dashboard navigation.
- Student directory, manual registration and Student 360 read-only profile.
- Course catalogue and timetable generator.
- All requested sidebar routes are present; some modules remain workspace foundations pending database workflows.

See [implementation roadmap](docs/IMPLEMENTATION_ROADMAP.md) for delivered scope and remaining modules. Do not use the ERP for live operations until remaining business workflows and security controls are complete and verified.
