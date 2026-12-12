import type { WorkspaceNotice } from '../../../packages/contracts/notices'

// Frequency, offset and decay in seconds. A settling fifth for completion,
// an ascending three-note phrase for a question and a low double tap for issues.
type Note = readonly [number, number, number]
const cues: Record<WorkspaceNotice['kind'], readonly Note[]> = {
  completed: [[784, 0, .28], [523.25, .115, .46]],
  questions: [[587.33, 0, .17], [739.99, .115, .2], [880, .26, .38]],
  issues: [[440, 0, .22], [392, .16, .3]],
}

let context: AudioContext | undefined
export async function playNotice(kind: WorkspaceNotice['kind']) {
  if (!context || context.state === 'closed') context = new AudioContext()
  const audio = context
  if (audio.state !== 'running') await audio.resume()
  const start = audio.currentTime + .012
  for (const [frequency, offset, decay] of cues[kind]) {
    const at = start + offset
    for (const [harmonic, volume] of [[1, .088], [2, .012]] as const) {
      const tone = audio.createOscillator()
      const envelope = audio.createGain()
      tone.frequency.value = frequency * harmonic
      envelope.gain.setValueAtTime(0, at)
      envelope.gain.linearRampToValueAtTime(volume, at + .012)
      envelope.gain.exponentialRampToValueAtTime(.0001, at + decay)
      tone.connect(envelope).connect(audio.destination)
      tone.start(at)
      tone.stop(at + decay + .01)
    }
  }
}
