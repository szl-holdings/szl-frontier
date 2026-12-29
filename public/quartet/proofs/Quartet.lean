/- Conditional reconstruction of the six implications on pp. 13-14 of
Birkar, Cascini, Hacon and McKernan, arXiv:math/0610203v2.
Index 0 is the chosen base dimension, index k+1 its successors.
This file does not assert that any geometric premise has been proved. -/
import Init

namespace Quartet

structure Claims where
  A : Nat → Prop
  B : Nat → Prop
  C : Nat → Prop
  D : Nat → Prop
  E : Nat → Prop
  F : Nat → Prop

structure Steps (p : Claims) : Prop where
  flips : ∀ i, p.F i → p.A (i+1)
  special : ∀ i, p.E i → p.B (i+1)
  models : ∀ i, p.A (i+1) → p.B (i+1) → p.C (i+1)
  nonvanishing : ∀ i, p.D i → p.B (i+1) → p.C (i+1) → p.D (i+1)
  finiteness : ∀ i, p.C (i+1) → p.D (i+1) → p.E (i+1)
  generation : ∀ i, p.C (i+1) → p.D (i+1) → p.E (i+1) → p.F (i+1)

def Carry (p : Claims) (i : Nat) := p.D i ∧ p.E i ∧ p.F i
def Full (p : Claims) (i : Nat) := p.A i ∧ p.B i ∧ p.C i ∧ Carry p i

theorem step {p : Claims} (s : Steps p) (i : Nat) (h : Carry p i) :
    Full p (i+1) := by
  have a := s.flips i h.2.2
  have b := s.special i h.2.1
  have c := s.models i a b
  have d := s.nonvanishing i h.1 b c
  have e := s.finiteness i c d
  exact ⟨a, b, c, d, e, s.generation i c d e⟩

theorem closure {p : Claims} (s : Steps p) (h : Carry p 0) :
    ∀ i, Full p (i+1) := by
  intro i
  induction i with
  | zero => exact step s 0 h
  | succ i ih => exact step s (i+1) ih.2.2.2

/- A single family of explicit models. All A,B,C are true at the base.
The last three predicates stay constant, even if a rule does not force them. -/
def exampleClaims (d e f : Prop) : Claims where
  A := fun | 0 => True | _+1 => f
  B := fun | 0 => True | _+1 => e
  C := fun | 0 => True | _+1 => f ∧ e
  D := fun _ => d
  E := fun _ => e
  F := fun _ => f

theorem validExample (d e f : Prop) : Steps (exampleClaims d e f) := by
  constructor
  · exact fun _ h => h
  · exact fun _ h => h
  · change ∀ _ : Nat, f → e → f ∧ e
    exact fun _ a b => ⟨a, b⟩
  · exact fun _ h _ _ => h
  · change ∀ _ : Nat, (f ∧ e) → d → e
    exact fun _ c _ => c.2
  · change ∀ _ : Nat, (f ∧ e) → d → e → f
    exact fun _ c _ _ => c.1

/- All three base assumptions are necessary for a uniform guarantee over
these abstract models. They may be related in a particular geometry. -/
theorem minimum (d e f : Prop) :
    (∀ p : Claims, Steps p → p.A 0 → p.B 0 → p.C 0 → (p.D 0 ↔ d) → (p.E 0 ↔ e) → (p.F 0 ↔ f) →
      ∀ i, Full p (i+1)) ↔ (d ∧ e ∧ f) := by
  constructor
  · intro h
    exact (h (exampleClaims d e f) (validExample d e f) trivial trivial trivial Iff.rfl Iff.rfl Iff.rfl 0).2.2.2
  · intro h p s _ _ _ hd he hf
    exact closure s ⟨hd.mpr h.1, he.mpr h.2.1, hf.mpr h.2.2⟩

/- Conditional application of Theorems D and C to the same class of
admissible pairs. The geometric meaning of 'effective' must coincide. -/
theorem modelOfPseudoEffective {Pairs : Type} {pseudo effective model : Pairs → Prop}
    (D : ∀ x, pseudo x → effective x) (C : ∀ x, effective x → model x) :
    ∀ x, pseudo x → model x :=
  fun x h => C x (D x h)

#print axioms closure
#print axioms minimum
#print axioms modelOfPseudoEffective
end Quartet
