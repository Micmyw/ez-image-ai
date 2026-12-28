// A short-lived, tab-bound file for an explicit guest sign-in. Nothing here authorizes
// an upload. Consume once into the local preview, then ask the signed-in user to use it.
type PhotoTool = "front-row" | "hungry-cat";
const ttl = 15 * 60_000;

function openStore(tool: PhotoTool) {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(`ezimage-${tool}-sign-in`, 1);
		request.onupgradeneeded = () => request.result.createObjectStore("photos");
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function transfer(tool: PhotoTool, id: string, file?: File) {
	const db = await openStore(tool);
	try {
		return await new Promise<File | null>((resolve, reject) => {
			const tx = db.transaction("photos", "readwrite");
			const store = tx.objectStore("photos");
			const now = Date.now();
			let restored: File | null = null;
			tx.oncomplete = () => resolve(restored);
			tx.onabort = () => reject(tx.error);
			const cursor = store.openCursor(null, "prev");
			let kept = 0;
			cursor.onsuccess = () => {
				const item = cursor.result;
				if (!item) {
					if (file) store.put({ savedAt: now, file }, id);
					return;
				}
				const record = item.value;
				const valid =
					record?.savedAt <= now && now - record.savedAt < ttl && record.file instanceof File;
				if (item.key === id && valid && !file) restored = record.file;
				if (item.key === id || !valid || ++kept > (file ? 2 : 3)) item.delete();
				item.continue();
			};
		});
	} finally {
		db.close();
	}
}

export async function saveLoginPhoto(file?: File, tool: PhotoTool = "front-row") {
	await discardLoginPhoto(tool);
	if (!file) return;
	const id = Date.now() + "-" + crypto.randomUUID();
	await transfer(tool, id, file);
	try {
		sessionStorage.setItem(tool + ":sign-in-photo", id);
	} catch (error) {
		await transfer(tool, id);
		throw error;
	}
}

export async function discardLoginPhoto(tool: PhotoTool = "front-row") {
	const key = tool + ":sign-in-photo";
	const id = sessionStorage.getItem(key);
	if (!id) return;
	sessionStorage.removeItem(key);
	await transfer(tool, id);
}

export async function takeLoginPhoto(tool: PhotoTool = "front-row") {
	const key = tool + ":sign-in-photo";
	const id = sessionStorage.getItem(key);
	sessionStorage.removeItem(key);
	return id ? transfer(tool, id) : null;
}
