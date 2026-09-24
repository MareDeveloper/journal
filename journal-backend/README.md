# Journal Backend

This is the backend for the Journal application, built with Strapi.

## Prerequisites

Before you begin, ensure you have the following installed:

- Node.js: >=20.0.0
- npm: >=6.0.0
- PostgreSQL

## Getting Started

1.  **Clone the repository:**

    ```bash
    git clone <your-repository-url>
    cd Journal/journal-backend
    ```

2.  **Install dependencies:**

    ```bash
    npm install
    ```

3.  **Set up environment variables:**

    Create a `.env` file in the `journal-backend` directory and copy the contents of `.env.example`.

    ```bash
    cp .env.example .env
    ```

    Update the `.env` file with your specific configuration, especially the database credentials and secrets.

    ```
    HOST=0.0.0.0
    PORT=1337
    APP_KEYS="<your_app_key1>,<your_app_key2>"
    API_TOKEN_SALT=<your_salt>
    ADMIN_JWT_SECRET=<your_secret>
    TRANSFER_TOKEN_SALT=<your_salt>
    JWT_SECRET=<your_secret>
    ENCRYPTION_KEY=<your_key>

    # Database
    DATABASE_CLIENT=postgres
    DATABASE_HOST=127.0.0.1
    DATABASE_PORT=5432
    DATABASE_NAME=<your_db_name>
    DATABASE_USERNAME=<your_db_username>
    DATABASE_PASSWORD=<your_db_password>
    DATABASE_SCHEMA=public
    ```
    *Note: You will need to add the database connection details to your `.env` file. These are not present in the `.env.example` file.*

4.  **Run the application:**

    For development with auto-reloading:

    ```bash
    npm run develop
    ```

    To start the application for production:

    ```bash
    npm run start
    ```

    The application will be running at `http://localhost:1337`.

## Available API Endpoints

The following API endpoints are available:

-   `/api/tags`
-   `/api/trades`

## Building for Production

To build the admin panel for production:

```bash
npm run build
```

## Resetting the Strapi admin password

If you are locked out of `/admin` on a server (and the normal "forgot password"
email flow is not usable), use the reset script. Run it on the machine that owns
the database, with `journal-backend` as the working directory:

```bash
# 1) See which admin accounts exist
node scripts/reset-admin-password.js --list

# 2) Reset by email
node scripts/reset-admin-password.js --email you@example.com --password 'NewStrongPass123!'

# 3) Or reset by numeric id
node scripts/reset-admin-password.js --id 1 --password 'NewStrongPass123!'
```

The script hashes the password with Strapi's own `admin::auth` service (bcrypt),
clears `resetPasswordToken` and sets `isActive=true` / `blocked=false`, then
re-validates the new password against the stored hash and prints `PASS`/`FAIL`.

> **Important:** the script boots Strapi from the **compiled `dist/`** output
> (this project's configs are TypeScript, compiled to `dist/config/*.js`).
> If you have changed anything under `config/` or `src/`, run `npm run build`
> first, or the script will fail with
> `Cannot destructure property 'client' of 'db.config.connection'`.

> Stop the running app (`pm2 stop strapi`) or make sure it is up-to-date before
> resetting, and change the password again once you are back in.

## Deployment

For deployment, you can use `strapi deploy`.

```bash
strapi deploy
```

Refer to the official [Strapi deployment documentation](https://docs.strapi.io/dev-docs/deployment) for more details.