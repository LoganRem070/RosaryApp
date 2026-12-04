import * as SQLite from 'expo-sqlite';

export type PrayerPage = {
  reading: string;
  text: string;
  image: string;
};

type RosaryApiRow = {
  mystery: string;
  decade: number;
  number: number;
  language: string;
  reading: string | null;
  prayerId: number;
  prayerName: string;
  prayerText: string;
  image: string | null;
};

const baseUrl = 'http://localhost:8081/rosary';//'https://rosaryapp-production.up.railway.app/rosary';
const mysteryDownloads = new Map<string, Promise<void>>();
let databasePromise: Promise<SQLite.SQLiteDatabase> | undefined;
let writeQueue: Promise<void> = Promise.resolve();

async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!databasePromise) {
    const opening = (async () => {
      const db = await SQLite.openDatabaseAsync('rosary-cache.db');
      await db.execAsync(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS prayers (
          prayer_id INTEGER NOT NULL,
          language TEXT NOT NULL,
          name TEXT NOT NULL,
          text TEXT NOT NULL,
          PRIMARY KEY (prayer_id, language)
        );
        CREATE TABLE IF NOT EXISTS rosaries (
          mystery TEXT NOT NULL,
          decade INTEGER NOT NULL,
          number INTEGER NOT NULL,
          language TEXT NOT NULL,
          reading TEXT,
          prayer_id INTEGER NOT NULL,
          image TEXT,
          PRIMARY KEY (mystery, decade, number, language),
          FOREIGN KEY (prayer_id, language)
            REFERENCES prayers (prayer_id, language)
        );
      `);
      return db;
    })();
    databasePromise = opening;
  }

  try {
    return await databasePromise;
  } catch (error) {
    databasePromise = undefined;
    throw error;
  }
}

function urlFor(params: URLSearchParams): string {
  return `${baseUrl}?${params.toString()}`;
}

async function getCachedPrayer(
  db: SQLite.SQLiteDatabase,
  mystery: string,
  decade: number,
  prayer: number,
  language: string
): Promise<RosaryApiRow | null> {
  return db.getFirstAsync<RosaryApiRow>(
    `SELECT r.mystery, r.decade, r.number, r.language, r.reading,
            r.prayer_id AS prayerId, p.name AS prayerName, p.text AS prayerText,
            (SELECT image FROM rosaries AS image_row
             WHERE image_row.mystery = r.mystery
               AND image_row.decade = r.decade
               AND image_row.language = r.language
               AND image_row.number = 0) AS image
     FROM rosaries AS r
     JOIN prayers AS p
       ON p.prayer_id = r.prayer_id AND p.language = r.language
     WHERE r.mystery = ? AND r.decade = ? AND r.number = ? AND r.language = ?`,
    mystery,
    decade,
    prayer,
    language
  );
}

async function saveRows(
  db: SQLite.SQLiteDatabase,
  rows: RosaryApiRow[]
): Promise<void> {
  const write = writeQueue.then(() =>
    db.withTransactionAsync(async () => {
      for (const row of rows) {
        if (!Number.isInteger(row.prayerId)) {
          throw new Error('The Rosary API response is missing a valid prayerId.');
        }

        await db.runAsync(
          `INSERT INTO prayers (prayer_id, language, name, text)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (prayer_id, language) DO UPDATE SET
             name = excluded.name,
             text = excluded.text`,
          row.prayerId,
          row.language,
          row.prayerName,
          row.prayerText
        );
        await db.runAsync(
          `INSERT INTO rosaries
             (mystery, decade, number, language, reading, prayer_id, image)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (mystery, decade, number, language) DO UPDATE SET
             reading = excluded.reading,
             prayer_id = excluded.prayer_id,
             image = excluded.image`,
          row.mystery,
          row.decade,
          row.number,
          row.language,
          row.reading,
          row.prayerId,
          row.number === 0 ? row.image : null
        );
      }
    })
  );
  writeQueue = write.catch(() => undefined);
  await write;
}

async function ensureMysteryCached(
  db: SQLite.SQLiteDatabase,
  mystery: string,
  language: string
): Promise<void> {
  const downloadKey = JSON.stringify([mystery, language]);
  const activeDownload = mysteryDownloads.get(downloadKey);
  if (activeDownload) {
    await activeDownload;
    return;
  }

  const cachedCount = await db.getFirstAsync<{ count: number }>(
    'SELECT COUNT(*) AS count FROM rosaries WHERE mystery = ? AND language = ?',
    mystery,
    language
  );
  if (cachedCount && cachedCount.count > 0) {
    return;
  }

  const concurrentDownload = mysteryDownloads.get(downloadKey);
  if (concurrentDownload) {
    await concurrentDownload;
    return;
  }

  const params = new URLSearchParams({ mystery, language });
  const download = (async () => {
    let rows: RosaryApiRow[];
    try {
      rows = await getJson<RosaryApiRow[]>(urlFor(params));
    } catch (error) {
      console.warn(
        '[Rosary API] Could not download the full mystery; falling back to the requested prayer:',
        error
      );
      return;
    }

    if (rows.length > 0) {
      await saveRows(db, rows);
    }
  })();
  mysteryDownloads.set(downloadKey, download);

  try {
    await download;
  } finally {
    if (mysteryDownloads.get(downloadKey) === download) {
      mysteryDownloads.delete(downloadKey);
    }
  }
}

async function getJson<T>(url: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    console.error('[Rosary API] Request failed before receiving a response:', {
      url,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
      errorStack: error instanceof Error ? error.stack : undefined,
    });
    throw error;
  }

  const data = await response.json();
  console.log('[Rosary API] Response:', {
    url,
    status: response.status,
    ok: response.ok,
  });

  if (!response.ok) {
    const message =
      typeof data === 'object' && data !== null && 'error' in data
        ? String(data.error)
        : `Request failed with status ${response.status}`;
    throw new Error(message);
  }

  return data as T;
}

export class http {
  static async getPrayerData(
    mystery: string,
    decade: number,
    prayer: number,
    language = 'English'
  ): Promise<RosaryApiRow[]> {
    const normalizedLanguage = language.trim() || 'English';
    const db = await getDatabase();
    const downloadKey = JSON.stringify([mystery, normalizedLanguage]);
    const activeDownload = mysteryDownloads.get(downloadKey);
    if (activeDownload) {
      await activeDownload;
    }

    let cachedRow = await getCachedPrayer(
      db,
      mystery,
      decade,
      prayer,
      normalizedLanguage
    );
    if (cachedRow) {
      return [cachedRow];
    }

    await ensureMysteryCached(db, mystery, normalizedLanguage);
    cachedRow = await getCachedPrayer(
      db,
      mystery,
      decade,
      prayer,
      normalizedLanguage
    );
    if (cachedRow) {
      return [cachedRow];
    }

    const params = new URLSearchParams({
      mystery,
      decade: String(decade),
      number: String(prayer),
      language: normalizedLanguage,
    });
    const rows = await getJson<RosaryApiRow[]>(urlFor(params));
    console.log('[Rosary API] Received data:', rows);
    return rows;
  }
}
