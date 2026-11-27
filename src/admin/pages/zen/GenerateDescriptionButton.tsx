/** "Write with AI" for an episode description, embedded in the episode editor. */
export interface GenerateDescriptionButtonProps {
  episodeId: number;
  /** Current title/notes the AI should use as context. */
  context: { title: string; description: string; notes?: string };
  onGenerated: (descriptionHtml: string) => void;
}
export default function GenerateDescriptionButton(_props: GenerateDescriptionButtonProps) {
  return null;
}
