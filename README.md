# Opportunity Bridge on free hosting

The Render Free Web Service serves the catalogue and account API over HTTPS. Neon Free Postgres keeps registrations and saved profile data when the web service sleeps, restarts, or is redeployed.

## Publish the site

1. Extract this package and commit its files to the root of `medboy65/test-opc`.
2. Create a project on the **Free** plan in [Neon](https://console.neon.tech/). A project you own can hold student records. Use an unclaimed project only for disposable testing.
3. In the Neon project, choose **Connect** and copy the Postgres connection string.
4. In [Render](https://dashboard.render.com/), create a **Blueprint** from the GitHub repository. Give Render access to that repository if prompted. Check that the web service is **Free** and paste the connection string into the private `DATABASE_URL` field. Keep the connection string in Render. The Blueprint declares no disks or paid instances.
5. After the deploy passes its health check, open the Render HTTPS URL. Sign up with a test email and password, then sign in and save an academic profile. Use **Find matching opportunities** to save eligibility answers. Sign out and sign back in to confirm that the profile and answers load.

For an existing Render Web Service, set **Free**, use `npm ci --omit=dev` for the build command, `node local-server.mjs` for the start command, and `/healthz` as the health check path. Set `NODE_VERSION` to `24.x` and add the private `DATABASE_URL` under **Environment**.

The free web service may take about a minute to wake after idling. Check your Render workspace limits and [Render's free service documentation](https://render.com/docs/free). Keep your Neon project on the [Free plan](https://neon.com/pricing). Password reset email is optional and requires `RESEND_API_KEY` plus a verified `RESET_FROM_EMAIL` sender.

## How student data is saved

The browser sends registration and profile requests to an account API over HTTPS. Render validates them and writes to Neon. Each student's profile, preferences, and eligibility answers point to the same private account ID. Signing in starts a session that lets the API retrieve that account's records.

| When a student… | Neon table | Stored data |
| --- | --- | --- |
| Creates an account | `accounts` | Internal account ID, username, email, display name, and a salted password hash |
| Signs in | `account_sessions` | Hashed session token, owner account ID, and expiration |
| Saves an academic profile | `academic_profiles` | Degree level, major, study year, skills, languages, and interests |
| Saves catalogue preferences | `opportunity_preferences` | Destination, opportunity type, and funding preference |
| Checks eligibility | `matching_answers` | The answers the student chose to save |

The website displays matching results by comparing those saved answers and profile data with listing requirements. It calculates results on demand.

### View a test account in Neon

Sign in to your own Neon console, open **SQL Editor**, and run the read-only query below after replacing `demo_student` with a test username you created. It shows which records exist without displaying emails, passwords, sessions, or questionnaire contents.

```sql
SELECT a.username,
       p.account_id IS NOT NULL AS profile_saved,
       o.account_id IS NOT NULL AS preferences_saved,
       m.account_id IS NOT NULL AS eligibility_answers_saved
FROM accounts AS a
LEFT JOIN academic_profiles AS p ON p.account_id = a.id
LEFT JOIN opportunity_preferences AS o ON o.account_id = a.id
LEFT JOIN matching_answers AS m ON m.account_id = a.id
WHERE a.username_key = 'demo_student';
```

The **Tables** view lets an authorized project owner inspect records privately. Keep the Neon console and connection string restricted to authorized site operators.

## Local preview

With Node.js 24 or newer, run `node local-server.mjs` from this directory. Open `http://127.0.0.1:8080`. The local preview can use its own SQLite test database. The deployed service requires Postgres and exits if the database connection is missing or fails.
