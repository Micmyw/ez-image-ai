import { FreeToolPage, toolMetadata } from "../../../modules/free-tools/FreeToolPage";
import type { PublicMetadataProps } from "../../../modules/public-content/lib/indexing";

export function generateMetadata(props: PublicMetadataProps) {
	return toolMetadata("compress", props);
}

export default function Page({ searchParams }: PublicMetadataProps) {
	return <FreeToolPage tool="compress" searchParams={searchParams} />;
}
