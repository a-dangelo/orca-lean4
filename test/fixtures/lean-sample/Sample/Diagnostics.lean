import Sample.Helper

open Sample

/-- Deliberate type mismatch error used to verify inline diagnostics. -/
def brokenPair : Pair Nat := ⟨1, "not_a_nat"⟩
