import { runBrowserMiniDrc, type MiniDrcReport, type MiniDrcWorkerInput } from './miniDrcEngine'

interface WorkerReq {
  seq: number
  payload: MiniDrcWorkerInput
}

interface WorkerResp {
  seq: number
  report: MiniDrcReport
}

self.onmessage = (ev: MessageEvent<WorkerReq>) => {
  const { seq, payload } = ev.data
  const report = runBrowserMiniDrc(payload)
  const resp: WorkerResp = { seq, report }
  self.postMessage(resp)
}
