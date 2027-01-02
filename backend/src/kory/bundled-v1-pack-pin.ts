/** Null only for source/dev and intentional legacy tooling. The actual
 * standalone desktop/CI Bun compiler replaces this stub with a sealed digest
 * of the selected authored package resource manifest. */
export interface BundledV1PackPin {
  readonly schemaVersion: 1;
  readonly packId: string;
  readonly manifestSha256: string;
  readonly expectedPackageCount: number;
}
export const EMBEDDED_BUNDLED_V1_PACK: BundledV1PackPin | null = null;
