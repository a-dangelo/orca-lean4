namespace Sample

/-- A pair of values of the same type, used as a hover and Go to Definition target. -/
structure Pair (α : Type) where
  fst : α
  snd : α

/-- Swap the two components of a pair. -/
def Pair.swap {α : Type} (p : Pair α) : Pair α :=
  { fst := p.snd, snd := p.fst }

/-- Swapping twice returns the original pair. -/
theorem Pair.swap_swap {α : Type} (p : Pair α) : p.swap.swap = p := by
  cases p
  rfl

/-- Composition of pair-valued maps, with Unicode type variables `α` and `β`. -/
def Pair.map {α β : Type} (f : α → β) (p : Pair α) : Pair β :=
  ⟨f p.fst, f p.snd⟩

/-- Mapping the identity function leaves a pair unchanged. -/
theorem Pair.map_id {α : Type} (p : Pair α) : p.map id = p := by
  cases p
  rfl

/-- Every proposition implies itself. -/
theorem imp_self' (P : Prop) : P → P := fun h => h

end Sample
