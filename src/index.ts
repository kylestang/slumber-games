import OAuth from "oauth-1.0a";
import jsSHA from "jssha";
import { DateTime } from "luxon";

interface Env {
    db: D1Database;
    SLUMBER_USER: string;
    SLUMBER_PASSWORD: string;
    SLUMBER_ENDPOINTS: string;
};

type User = {
    userId: number,
    username: string,
    oauthToken: string,
    oauthTokenSecret: string,
};

type SleepData = {
    userId: number,
    date: string,
    seconds: number,
};

type SleepResponse = {
    individualStats: {
        calendarDate: string,
        values: {
            totalSleepTimeInSeconds: number,
        },
    }[]
}

type AuthToken = {
    access_token: string
};

type UserAccess = {
    user: User,
    access: AuthToken,
};

type SleepRecord = {
    username: string,
    seconds: number,
};

// Keys presumably from the android app
// https://github.com/matin/garth/discussions/36
const CONSUMER_KEY = "fc3e99d2-118c-44b8-8ae3-03370dde24c0";
const CONSUMER_SECRET = "E08WAR897WEy2knn7aFBrvegVAf0AFdWBBF";

const EXCHANGE_URL = "https://connectapi.garmin.com/oauth-service/oauth/exchange/user/2.0";
const SLEEP_URL = "https://connectapi.garmin.com/sleep-service/stats/sleep/daily";

const OAUTH_BASE = new OAuth({
    consumer: {
        key: CONSUMER_KEY,
        secret: CONSUMER_SECRET,
    },
    signature_method: 'HMAC-SHA1',
    hash_function(base_string: string, key: string) {
        return new jsSHA("SHA-1",
            "TEXT",
            {
                hmacKey: { value: key, format: "TEXT" },
            }).update(base_string).getHash("B64");
    },
});

export default {
    async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext) {
        console.log("Schedule");
        await updateAppData(env.db, env.SLUMBER_ENDPOINTS);
    },

    async fetch(request: Request, env: Env) {
        console.log("Request");

        if (!authenticate(request, env)) {
            return new Response("Come back with a warrant", {
                status: 401,
                headers: {
                    // Prompts the user for credentials.
                    "WWW-Authenticate": 'Basic realm="New phone, who dis?", charset="UTF-8"',
                },
            });
        }

        let path = new URL(request.url).pathname.substring(1);
        const month = path === "" ? DateTime.now() : DateTime.fromFormat(path, "yyyy-MM");

        if (!month.isValid) {
            return new Response("400: Bad month", { status: 400 });
        }

        const html = await template_html(env.db, month);
        return new Response(html, {
            headers: {
                "content-type": "text/html;charset=UTF-8",
            },
        });
    }
};

function authenticate(request: Request, env: Env): boolean {
    const authorization = request.headers.get("Authorization");

    if (!authorization) {
        return false;
    }

    const [scheme, encoded] = authorization.split(" ");
    if (!encoded || scheme !== "Basic") {
        return false;
    }

    const credentials = atob(encoded);
    const index = credentials.indexOf(":");
    const user = credentials.substring(0, index);
    const pass = credentials.substring(index + 1);

    // Yes, I know I should be using a cryptographically secure string comparison
    // to prevent timing attacks. I can't be bothered.
    return user === env.SLUMBER_USER && pass === env.SLUMBER_PASSWORD;
}


async function updateAppData(db: D1Database, endpoints: string) {
    await setupDB(db);
    const users: User[] = await getUsers(db);
    const userAccess: UserAccess[] = await getAuthTokens(users);
    const sleepData: SleepData[] = await getSleepData(userAccess);
    const endpointSleepData: SleepData[] = await getEndpointSleepData(endpoints);
    const combinedSleepData: SleepData[] = [...sleepData, ...endpointSleepData];
    await storeSleepData(db, combinedSleepData);
    console.log("Done!");
};

async function getEndpointSleepData(endpoints: string): Promise<SleepData[]> {
    const sleepData: SleepData[] = []

    const endpointUrls = endpoints.split(',').map(url => url.trim());
    for (const url of endpointUrls) {
        try {
            const response = await fetch(url);
            const jsonData = await response.json();
            if (Array.isArray(jsonData)) {
                sleepData.push(...jsonData);
            }
        } catch (error) {
            console.error(`Failed to fetch data from ${url.split("/")[0]}:`, error);
        }
    }

    return sleepData;
}

async function setupDB(db: D1Database) {
    await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS users (
                    userId INTEGER PRIMARY KEY,
                    username TEXT NOT NULL,
                    oauthToken TEXT NOT NULL,
                    oauthTokenSecret TEXT NOT NULL);`),
        db.prepare(`CREATE TABLE IF NOT EXISTS sleep (
                    userId INTEGER NOT NULL,
                    seconds INTEGER NOT NULL,
                    date TEXT NOT NULL,
                    PRIMARY KEY (userId, date),
                    FOREIGN KEY (userId) REFERENCES users(userId)
                    ON DELETE CASCADE);`
        )]);
}

async function getUsers(db: D1Database): Promise<User[]> {
    const { results } = await db.prepare("SELECT userId, username, oauthToken, oauthTokenSecret FROM users").all<User>();
    return results;
};

async function getAuthTokens(users: User[]): Promise<UserAccess[]> {
    const userAccess: UserAccess[] = [];

    for (const user of users) {
        const requestData = {
            url: EXCHANGE_URL,
            method: 'POST',
        }

        const token = {
            key: user.oauthToken,
            secret: user.oauthTokenSecret,
        }
        const authorization = OAUTH_BASE.authorize(requestData, token);
        const headers = OAUTH_BASE.toHeader(authorization);

        const req = new Request(requestData.url, {
            method: requestData.method,
            headers: {
                "Authorization": headers.Authorization,
                "User-Agent": "com.garmin.android.apps.connectmobile",
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept-Encoding": "gzip, deflate",
                "Accept": "*/*",
            },
        });

        const resp = await fetch(req);
        const authToken: AuthToken = await resp.json();
        userAccess.push({ user: user, access: authToken });
    }
    return userAccess;
}

async function getSleepData(accessCreds: UserAccess[]): Promise<SleepData[]> {
    const sleepData: SleepData[] = [];

    const start_date: string = DateTime.now().minus({ days: 14 }).toISODate();
    const end_date: string = DateTime.now().toISODate();
    const url: string = `${SLEEP_URL}/${start_date}/${end_date}`

    for (const userCreds of accessCreds) {

        const authHeader: string = `Bearer ${userCreds.access.access_token}`;

        const req = new Request(url, {
            headers: {
                "Authorization": authHeader,
            }
        });

        const resp = await fetch(req);

        console.log("RESPONSE: " + JSON.stringify(resp));

        const body: SleepResponse = await resp.json();

        for (const day of body.individualStats) {
            sleepData.push({ userId: userCreds.user.userId, seconds: day.values.totalSleepTimeInSeconds, date: day.calendarDate });
        }
    }

    return sleepData;
}

async function storeSleepData(db: D1Database, sleepData: SleepData[]) {
    if (sleepData.length == 0) {
        return;
    }

    const stmt = db.prepare(`INSERT INTO sleep(userId, seconds, date)
                            VALUES(?1, ?2, ?3) ON CONFLICT DO UPDATE SET
                            seconds=?2`);

    const updates = sleepData.map((data) => {
        return stmt.bind(data.userId, data.seconds, data.date);
    });

    await db.batch(updates);
}

async function loadSleepRecords(db: D1Database, month: DateTime): Promise<SleepRecord[]> {
    const stmt = db.prepare(`SELECT username, SUM(seconds) AS seconds
               FROM sleep JOIN users USING (userId)
               WHERE date BETWEEN ?1 AND ?2
               GROUP BY userId ORDER BY SUM(seconds) DESC`)
        .bind(month.startOf('month').toISODate(), month.endOf('month').toISODate());

    const { results } = await stmt.all<SleepRecord>();

    return results;
}

// Look, a template engine feels like overkill
async function template_html(db: D1Database, month: DateTime): Promise<string> {
    const records: SleepRecord[] = await loadSleepRecords(db, month);

    let html = `
<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Slumber Games</title>
  <link
  rel="stylesheet"
  href="https://cdn.jsdelivr.net/npm/@picocss/pico@2/css/pico.purple.min.css">
</head>
<body>
<main class="container">
<h1 onclick="location.href='/'" style="cursor: pointer;">Slumber Games</h1>
<p>
<a href='${month.minus({ months: 1 }).toFormat("yyyy-MM")}'>⬅️</a>
${month.toFormat("MMMM yyyy")}
<a href='${month.plus({ months: 1 }).toFormat("yyyy-MM")}'>➡️</a>
</p>
<table>
<thead>
<tr>
<th>😴 User</th>
<th>💤 Sleep</th>
</tr>
</thead>
<tbody>
`

    if (records.length > 0) {
        html += `
        <tr>
        <td>👑 ${records[0].username.replaceAll(/[^\w]/g, '')}</td>
        <td>${Math.floor(records[0].seconds / 3600)} hours ${Math.floor((records[0].seconds % 3600) / 60)} minutes</td>
        </tr>
        `
    }

    for (let i = 1; i < records.length; i++) {
        html += `
    <tr>
    <td>${records[i].username.replaceAll(/[^\w]/g, '')}</td>
    <td>${Math.floor(records[i].seconds / 3600)} hours ${Math.floor((records[i].seconds % 3600) / 60)} minutes</td>
    </tr>
    `
    }

    html += `
</tbody>
</table>

</body>
</body>
</html>
    `;

    return html;
};
