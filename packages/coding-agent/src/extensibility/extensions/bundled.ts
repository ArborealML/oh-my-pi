export interface BundledExtension {
	readonly name: string;
	readonly description: string;
	readonly source: string;
}

/** Arboreal binary builds supply this module in memory. Standard OMP builds have no bundled profile extensions. */
export const bundledExtensions: readonly BundledExtension[] = [];
