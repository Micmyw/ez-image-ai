import { FreeToolPage, toolMetadata } from "../../../modules/free-tools/FreeToolPage";
import type { PublicMetadataProps } from "../../../modules/public-content/lib/indexing";

export function generateMetadata(props: PublicMetadataProps) {
	return toolMetadata("heic", props);
}

export default function Page({ searchParams }: PublicMetadataProps) {
	return <FreeToolPage tool="heic" searchParams={searchParams} />;
}
