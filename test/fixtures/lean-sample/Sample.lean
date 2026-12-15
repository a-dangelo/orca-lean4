import Sample.Helper

open Sample

/-- A concrete pair of natural numbers. -/
def examplePair : Pair Nat := ⟨1, 2⟩

/-- Term-mode declaration for term goal inspection. -/
def swapped : Pair Nat := examplePair.swap

/-- Multi-step tactic proof with intermediate goals for InfoView. -/
theorem forall_imp_self : ∀ P Q : Prop, P → Q → P := by
  intro P Q hP _hQ
  exact hP

/-- Cross-file theorem referencing `Pair.swap_swap` from `Sample.Helper`. -/
theorem example_swap_swap : examplePair.swap.swap = examplePair := by
  exact Pair.swap_swap examplePair

/-- Tactic proof with intermediate `have` step for goal transitions. -/
theorem pair_fst_swap (α : Type) (a b : α) : (Pair.mk a b).swap.fst = b := by
  have h : (Pair.mk a b).swap = Pair.mk b a := rfl
  rw [h]
