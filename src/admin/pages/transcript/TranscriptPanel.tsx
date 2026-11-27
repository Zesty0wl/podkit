/** Transcript tools for one episode, embedded in the episode editor (AssemblyAI jobs, speaker names, VTT upload/edit). */
export interface TranscriptPanelProps {
  episodeId: number;
  /** Called after the transcript changes so the editor can refresh the episode. */
  onChange?: () => void;
}
export default function TranscriptPanel(_props: TranscriptPanelProps) {
  return <div>Transcript (to do)</div>;
}
