const DATABASE_NAME = "ezpic-guest-device";
const STORE_NAME = "identity";
const DEVICE_KEY = "guest-device-id";
let pending: Promise<string> | undefined;

export function getGuestDeviceId(): Promise<string> {
	// Share concurrent callers only. A later action must respect cleared site data.
	return (pending ??= loadDeviceId().finally(() => {
		pending = undefined;
	}));
}

async function loadDeviceId(): Promise<string> {
	if (typeof indexedDB === "undefined") return crypto.randomUUID();
	const database = await openDatabase();
	try {
		// A single transaction also serializes the first edit in separate tabs.
		return await new Promise<string>((resolve, reject) => {
			const transaction = database.transaction(STORE_NAME, "readwrite");
			const store = transaction.objectStore(STORE_NAME);
			const request = store.get(DEVICE_KEY);
			let deviceId: string;
			transaction.onabort = () => reject(new Error("GUEST_DEVICE_UNAVAILABLE"));
			transaction.oncomplete = () => resolve(deviceId);
			request.onsuccess = () => {
				const existing = request.result;
				if (typeof existing === "string" && isUuid(existing)) {
					deviceId = existing;
					return;
				}
				deviceId = crypto.randomUUID();
				store.put(deviceId, DEVICE_KEY);
			};
		});
	} finally {
		database.close();
	}
}

function openDatabase(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DATABASE_NAME, 1);
		request.onerror = () => reject(new Error("GUEST_DEVICE_UNAVAILABLE"));
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(STORE_NAME)) {
				request.result.createObjectStore(STORE_NAME);
			}
		};
		request.onsuccess = () => resolve(request.result);
	});
}

function isUuid(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
