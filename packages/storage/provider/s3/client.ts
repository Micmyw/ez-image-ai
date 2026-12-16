import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	HeadBucketCommand,
	PutObjectCommand,
	ListMultipartUploadsCommand,
	S3Client,
	UploadPartCommand,
	type GetObjectCommandInput,
	type PutObjectCommandInput,
	type HeadObjectCommandInput,
	type DeleteObjectCommandInput,
	type HeadBucketCommandInput,
	type CreateMultipartUploadCommandInput,
	type CompleteMultipartUploadCommandInput,
	type AbortMultipartUploadCommandInput,
	type UploadPartCommandInput,
	type ListMultipartUploadsCommandInput,
} from "@aws-sdk/client-s3";
import { getSignedUrl as getS3SignedUrl } from "@aws-sdk/s3-request-presigner";

let s3Client: S3Client | null = null;
let streamingS3Client: S3Client | null = null;

function getS3Client(streaming = false): S3Client {
	const existing = streaming ? streamingS3Client : s3Client;
	if (existing) return existing;
	const endpoint = process.env.S3_ENDPOINT;
	const accessKeyId = process.env.S3_ACCESS_KEY_ID;
	const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
	if (!endpoint) throw new Error("Missing env variable S3_ENDPOINT");
	if (!accessKeyId) throw new Error("Missing env variable S3_ACCESS_KEY_ID");
	if (!secretAccessKey) throw new Error("Missing env variable S3_SECRET_ACCESS_KEY");
	const client = new S3Client({
		region: process.env.S3_REGION || "auto",
		endpoint,
		forcePathStyle: true,
		credentials: { accessKeyId, secretAccessKey },
		// Presigning a stream must not freeze an optional checksum for an empty
		// command body. HTTPS protects transport; we hash every source byte and
		// persist that identity only after the conditional PUT completes.
		...(streaming ? { requestChecksumCalculation: "WHEN_REQUIRED" as const } : {}),
	});
	if (streaming) streamingS3Client = client;
	else s3Client = client;
	return client;
}

export function getObject(input: GetObjectCommandInput) {
	return getS3Client().send(new GetObjectCommand(input));
}

export function putObject(input: PutObjectCommandInput) {
	return getS3Client().send(new PutObjectCommand(input));
}

export function headObject(input: HeadObjectCommandInput) {
	return getS3Client().send(new HeadObjectCommand(input));
}

export function deleteObject(input: DeleteObjectCommandInput) {
	return getS3Client().send(new DeleteObjectCommand(input));
}

export function headBucket(input: HeadBucketCommandInput) {
	return getS3Client().send(new HeadBucketCommand(input));
}

export function createMultipartUpload(input: CreateMultipartUploadCommandInput) {
	return getS3Client().send(new CreateMultipartUploadCommand(input));
}

export function completeMultipartUpload(input: CompleteMultipartUploadCommandInput) {
	return getS3Client().send(new CompleteMultipartUploadCommand(input));
}

export function abortMultipartUpload(input: AbortMultipartUploadCommandInput) {
	return getS3Client().send(new AbortMultipartUploadCommand(input));
}

export function uploadPart(input: UploadPartCommandInput, signal?: AbortSignal) {
	return getS3Client().send(
		new UploadPartCommand(input),
		signal ? { abortSignal: signal } : undefined,
	);
}

export function listMultipartUploads(input: ListMultipartUploadsCommandInput) {
	return getS3Client().send(new ListMultipartUploadsCommand(input));
}

export function signPut(
	input: PutObjectCommandInput,
	options: { expiresIn: number; signableHeaders?: Set<string> },
	streaming = false,
) {
	return getS3SignedUrl(getS3Client(streaming), new PutObjectCommand(input), options);
}

export function signGet(input: GetObjectCommandInput, expiresIn?: number) {
	return getS3SignedUrl(getS3Client(), new GetObjectCommand(input), { expiresIn });
}

export function signPart(input: UploadPartCommandInput, expiresIn: number) {
	return getS3SignedUrl(getS3Client(), new UploadPartCommand(input), { expiresIn });
}
