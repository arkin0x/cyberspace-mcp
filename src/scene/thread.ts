// thread.ts: a scene drawn on a thread of its own, as a proof is
// (chain/proofWorker.ts): a big place takes seconds, and on the server's own
// thread every other tool would wait for it. The thread ends with the job,
// and its memory with it.
//
// One scene is drawn at a time: each holds a double-size frame (about 60 MB
// for the largest picture), and an agent often runs on a small machine.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { drawScene, type Picture, type SceneJob } from './draw.js'

/** The longest one job may draw. The limits in draw.ts keep a real one far under it. */
const SCENE_MAX_MS = 90_000

type Answer = { pictures: Picture[] } | { error: string }

if (!isMainThread && parentPort && (workerData as { cyberspaceScene?: true } | null)?.cyberspaceScene === true) {
  let answer: Answer
  try { answer = { pictures: drawScene((workerData as { job: SceneJob }).job) } } catch (err) { answer = { error: err instanceof Error ? err.message : String(err) } }
  parentPort.postMessage(answer)
}

let last: Promise<unknown> = Promise.resolve()

/** Draw a job on a thread, after any already drawing. Ends the thread at once when `signal` aborts. */
export function drawInThread(job: SceneJob, signal?: AbortSignal): Promise<Picture[]> {
  const mine = last.then(() => start(job, signal))
  last = mine.catch(() => {})
  return mine
}

function start(job: SceneJob, signal?: AbortSignal): Promise<Picture[]> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('the scene was stopped')); return }
    const here = import.meta.url
    const source = here.endsWith('.ts')
    const data = { cyberspaceScene: true, job }
    // The job's arrays are copied to it, not moved: an object may be drawn again by the next call.
    const worker = new Worker(new URL(source ? './thread.ts' : './thread.js', here), { workerData: data, ...(source ? { execArgv: ['--import', 'tsx'] } : {}) })
    const settle = (answer: Answer): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if ('pictures' in answer) resolve(answer.pictures)
      else reject(new Error(answer.error))
      void worker.terminate()
    }
    const stop = (): void => settle({ error: 'the scene was stopped' })
    const timer = setTimeout(() => settle({ error: `the scene took longer than ${SCENE_MAX_MS / 1000} s to draw` }), SCENE_MAX_MS)
    signal?.addEventListener('abort', stop, { once: true })
    worker.on('message', settle)
    worker.on('error', (err) => settle({ error: err instanceof Error ? err.message : String(err) }))
    worker.on('exit', () => settle({ error: 'the drawing thread ended before it answered' }))
  })
}
