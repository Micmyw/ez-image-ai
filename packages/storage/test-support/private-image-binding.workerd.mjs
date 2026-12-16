import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const wrangler = createRequire(
	realpathSync(path.join(root, "apps/workflows/node_modules/wrangler/package.json")),
);
const { Miniflare, convertV4MiniflareOptions } = wrangler("miniflare");
const bundle = await wrangler("esbuild").build({
	stdin: {
		resolveDir: root,
		loader: "ts",
		contents: `
	import { Readable } from "node:stream";
	import {runWithCloudflareRemoteMedia} from "./packages/storage/lib/cloudflare-remote-media.ts";
	import { writeValidatedPrivateImageStream } from "./packages/storage/lib/streaming-private-image.ts";
	export default { async fetch(request,env){
		const {pathname,searchParams} = new URL(request.url);
		try {
			if(pathname.startsWith("/entry/")){
				const [, ,mode, name] = pathname.split("/");
				const key = "users/local/assets/"+name+"/original.png";
				const info = {bucket:"media",key,contentType:"image/png",contentLength:Number(searchParams.get("length"))};
				const access = ["read","stale","invalid"].includes(mode) || name==="denied" ? "read" : "image-write";
				const result=await runWithCloudflareRemoteMedia(async()=>{
					const storage=await import("./packages/storage/provider/s3/index.ts");
					if(mode==="guest") return storage.putGuestReference({...info,body:request.body,expectedSha256:searchParams.get("sha")});
					if(mode==="temporary") return storage.putTemporaryReferenceObject({...info,body:request.body});
					if(mode==="read"){
						const metadata=await storage.headObject(info);
						const range=await storage.readArchivedMediaStream({...info,ifMatch:metadata.etag,range:{start:2,end:8}});
						const bytes=await new Response(range.body).arrayBuffer();
						const header=await storage.readMediaHeader(info);
						const inspection=await storage.inspectPrivateMediaObject(info);
						return {metadata,length:range.contentLength,bytes:[...new Uint8Array(bytes)],header:[...header],inspection};
					}
					if(mode==="stale") return storage.readArchivedMediaStream({...info,ifMatch:'"old"'});
					if(mode==="invalid") return storage.readArchivedMediaStream({...info,key:"outside-private-space"});
					const reserved=[];
					if(mode==="buffer" || mode==="captured"){
						const body=Buffer.from(await request.arrayBuffer());
						const output=await storage.tryWriteImmutableGenerationImage({
							...info,freshClaim:true,body,reserve:async bytes=>{reserved.push(bytes)},
							expectedBodySha256: mode==="captured" ? searchParams.get("sha"):undefined,
						});
						return {...output,reserved};
					}
					const source=Readable.fromWeb(request.body);
					try {
						const output=await storage.tryWriteImmutableGenerationImage({
							...info,freshClaim:mode==="fresh",streamingOnly:true,
							openedSource:{stream:source,headers:{"content-length":String(info.contentLength)}},
							reserve:async bytes=>{reserved.push(bytes)}
						});
						return {...output,reserved};
					}finally{source.destroy()}
				},env.PRIVATE,access);
				return Response.json(result);
			}
			return Response.json(await writeValidatedPrivateImageStream({
				source:request.body,bucket:env.PRIVATE,key:pathname.slice(1),
				contentLength:Number(searchParams.get("length")),contentType:"image/png",
				expectedSha256:searchParams.get("sha") || undefined,timeoutMs:5000
			}));
		} catch(error) {
			return Response.json({code:error.code??error.message},{ status:error.$metadata?.httpStatusCode ?? 400 });
		}
	}};`,
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	conditions: ["workerd"],
	mainFields: ["module", "main"],
	external: ["node:*"],
	write: false,
});
const runtime = new Miniflare(
	convertV4MiniflareOptions({
		host: "127.0.0.1",
		port: 0,
		modules: true,
		script: bundle.outputFiles[0].text,
		compatibilityDate: "2026-09-10",
		compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
		r2Buckets: ["PRIVATE"],
		outboundService: () => {
			throw new Error("Unexpected network call");
		},
	}),
);
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const hash = (body) => createHash("sha256").update(body).digest("hex");
async function write(key, body, length = body.length, sha = hash(body)) {
	const response = await runtime.dispatchFetch(
		"https://test.invalid/" + key + "?length=" + length + "&sha=" + sha,
		{ method: "POST", body },
	);
	return { status: response.status, receipt: await response.json() };
}
try {
	const bucket = await runtime.getR2Bucket("PRIVATE");
	for (const mode of ["guest", "temporary", "buffer", "captured", "fresh", "resume"]) {
		assert.deepEqual(await write("entry/" + mode + "/denied", png), {
			status: 400,
			receipt: { code: "PRIVATE_IMAGE_WRITE_UNAVAILABLE" },
		});
		assert.equal(await bucket.head("users/local/assets/denied/original.png"), null);
	}
	const capturedKey = "users/local/assets/captured/original.png";
	const changedCapture = await write("entry/captured/captured", png, png.length, "b".repeat(64));
	assert.equal(changedCapture.status, 400, JSON.stringify(changedCapture));
	assert.equal(await bucket.head(capturedKey), null);
	const captured = await write("entry/captured/captured", png);
	assert.equal(captured.status, 200, JSON.stringify(captured));
	assert.equal(captured.receipt.sha256, hash(png));
	// A conflicting object may not replace the digest already committed at approval.
	const other = Buffer.from(png);
	other[15] ^= 1;
	assert.equal((await write("entry/captured/captured", other)).status, 400);
	assert.equal(hash(Buffer.from(await (await bucket.get(capturedKey)).arrayBuffer())), hash(png));
	for (const mb of [0, 2, 10, 25]) {
		const bytes = Math.max(16, mb * 1024 * 1024);
		const body = Buffer.alloc(bytes, 77);
		png.copy(body);
		const key = "private-" + mb,
			digest = hash(body);
		const first = await write(key, body, bytes, digest);
		assert.equal(first.status, 200, JSON.stringify(first));
		assert.equal(first.receipt.bytes, bytes);
		assert.equal(first.receipt.sha256, digest);
		const metadata = await bucket.head(key);
		assert.equal(metadata.httpEtag, first.receipt.etag);
		assert.equal(metadata.httpMetadata.contentType, "image/png");
		assert.equal((await write(key, Buffer.concat([png, Buffer.from("another")]))).status, 412);
		assert.equal(hash(Buffer.from(await (await bucket.get(key)).arrayBuffer())), digest);
	}
	// Exercise public entry points with no S3 credentials or external network.
	for (const mode of ["guest", "temporary", "fresh", "buffer"]) {
		const body = Buffer.alloc(
			(mode === "fresh" ? 25 : mode === "temporary" ? 20 : 10) * 1024 * 1024,
			0x32,
		);
		png.copy(body);
		const digest = hash(body);
		const result = await write("entry/" + mode + "/" + mode, body, body.length, digest);
		assert.equal(result.status, 200, JSON.stringify(result));
		assert.equal(result.receipt.bytes, body.length);
		assert.equal(result.receipt.sha256, digest);
		if (mode === "fresh" || mode === "buffer")
			assert.deepEqual(result.receipt.reserved, [body.length]);
		if (mode === "buffer") {
			const winner = await write("entry/buffer/buffer", png);
			assert.equal(winner.status, 200, JSON.stringify(winner));
			assert.equal(winner.receipt.sha256, digest);
			assert.deepEqual(winner.receipt.reserved, [png.length, body.length]);
		}
		const { receipt, status } = await write("entry/read/" + mode, png, body.length);
		assert.equal(status, 200, JSON.stringify(receipt));
		assert.equal(receipt.length, 7);
		assert.deepEqual(receipt.bytes, [...body.subarray(2, 9)]);
		assert.deepEqual(receipt.header, [...body.subarray(0, 64)]);
		assert.equal(receipt.metadata.etag, result.receipt.etag);
		assert.equal(receipt.inspection.sha256, digest);
		assert.equal((await write("entry/stale/" + mode, png)).status, 412);
	}
	assert.equal((await write("entry/invalid/key", png)).status, 400);
	assert.equal((await write("entry/read/missing", png)).status, 404);
	const guest = await write("entry/guest/conflict", png);
	assert.equal(guest.status, 200);
	assert.deepEqual(await write("entry/guest/conflict", png), guest);
	const changed = Buffer.from(png);
	changed[15] ^= 1;
	assert.equal((await write("entry/guest/conflict", changed)).status, 400);
	const existing = await write("entry/resume/fresh", changed);
	assert.equal(existing.status, 200, JSON.stringify(existing));
	assert.equal(existing.receipt.bytes, 25 * 1024 * 1024);
	assert.equal(
		existing.receipt.sha256,
		hash(
			Buffer.from(await (await bucket.get("users/local/assets/fresh/original.png")).arrayBuffer()),
		),
	);
	for (const [name, body, length, sha] of [
		["short", png, 30],
		["long", png, 15],
		["badType", Buffer.alloc(64), 64],
		["badHash", png, 16, "0".repeat(64)],
	]) {
		const response = await write(name, body, length, sha);
		assert.equal(response.status, 400, JSON.stringify(response));
		assert.equal(await bucket.head(name), null, name);
	}
	console.log(
		"Local workerd R2 checks passed for private streams, digests, conflicts and rejected writes.",
	);
} finally {
	await runtime.dispose();
}
