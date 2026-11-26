// Staging adapter for the published default-ring transfer_confidential_1_2 key.
// Build with GOOS=js GOARCH=wasm inside the pinned upstream Go module.
package main

import (
    "bytes"
    "crypto/sha256"
    "encoding/hex"
    "encoding/json"
    "runtime"
    "syscall/js"

    "github.com/consensys/gnark/logger"
    "github.com/helius-labs/zolana/prover/server/prover/common"
    "github.com/helius-labs/zolana/prover/server/prover/request"
)

const keyHash = "c0b5c1a1081136911a6ad5496fb989ed26d85b09e983a4d5048cff96e0833d85"
const keySize = 9268304

func copyBytes(v js.Value, max int) []byte {
    if !v.InstanceOf(js.Global().Get("Uint8Array")) { return nil }
    size := v.Get("byteLength").Int()
    if size < 1 || size > max { return nil }
    data := make([]byte,size)
    if js.CopyBytesToGo(data,v) != size { return nil }
    return data
}

func main() {
    runtime.GOMAXPROCS(1)
    logger.Disable()
    var system *common.TransferProofSystem
    js.Global().Set("loadSprSystem", js.FuncOf(func(_ js.Value, args []js.Value) (result any) {
        defer func(){ if recover()!=nil { result=false } }()
        if len(args)!=1 || system!=nil { return false }
        key := copyBytes(args[0],keySize)
        hash := sha256.Sum256(key)
        if len(key)!=keySize || hex.EncodeToString(hash[:])!=keyHash { return false }
        candidate := &common.TransferProofSystem{CircuitType:common.TransferConfidentialCircuitType, Confidential:true, ProvingKeySha256:hash}
        if _,err := candidate.UnsafeReadFrom(bytes.NewReader(key)); err != nil { return false }
        if candidate.NInputs != 1 || candidate.NOutputs != 2 || candidate.HasCommitment { return false }
        system = candidate
        return true
    }))
    js.Global().Set("proveSpr", js.FuncOf(func(_ js.Value, args []js.Value) (result any) {
        defer func(){ if recover()!=nil { result=nil } }()
        if len(args)!=1 || system==nil { return nil }
        body := copyBytes(args[0],256*1024)
        defer clear(body)
        tx,err := request.ParseStrict(body)
        if err!=nil || tx.Circuit!=common.TransferConfidentialCircuitType || tx.Inputs!=1 || tx.Outputs!=2 || tx.KeyFile!="transfer_confidential_1_2.key" { return nil }
        proof,err := tx.Prove(system,nil)
        if err!=nil || tx.Verify(system,proof)!=nil { return nil }
        wire,err := json.Marshal(proof)
        if err!=nil { return nil }
        return string(wire)
    }))
    select {}
}
