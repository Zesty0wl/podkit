/** Pick episode artwork from the Riffology Vault (album covers). Renders nothing when the Vault isn't enabled. */
export interface VaultArtPickerProps {
  episodeId: number;
  /** Search hint, e.g. the episode title. */
  query: string;
  /** Called with the R2 key of the imported artwork. */
  onPicked: (artworkKey: string) => void;
}
export default function VaultArtPicker(_props: VaultArtPickerProps) {
  return null;
}
