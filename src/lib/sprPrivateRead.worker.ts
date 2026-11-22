import { readPrivateSnapshot, type PrivateReadInput } from './sprPrivateSync'
import { PrivateReadError } from './sprReadGateway'

self.onmessage = async (event: MessageEvent<PrivateReadInput>) => {
  try {
    const snapshot = await readPrivateSnapshot(event.data, new AbortController().signal)
    self.postMessage({ snapshot })
  } catch (error) {
    self.postMessage({ failure: error instanceof PrivateReadError ? error.code : 'runtime' })
  }
}
