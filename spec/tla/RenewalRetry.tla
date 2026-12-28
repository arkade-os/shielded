---- MODULE RenewalRetry ----
EXTENDS Naturals
CONSTANT Fault
VARIABLES due, claim, journal, lost, fees, visible, history
vars == <<due, claim, journal, lost, fees>>
allVars == <<vars, visible, history>>
Carried == {"head","reserve"}
Pool == Carried \cup {"other"}

\* Neither listener recorded a failure. The indexer can still show the old
\* head unspent even while arkd owns it or has already settled it.
Init == /\ due = FALSE /\ claim = "old" /\ journal = "old"
        /\ lost = FALSE /\ fees = 0
        /\ visible \in SUBSET Pool /\ history = FALSE

IndexInputs == /\ ~(Carried \subseteq visible) /\ visible' = visible \cup Carried
               /\ UNCHANGED <<vars, history>>
IndexSettlement == /\ claim = "settled" /\ ~history /\ Fault # "noHistory"
                   /\ history' = TRUE /\ UNCHANGED <<vars, visible>>

Due == /\ ~due /\ due' = TRUE /\ UNCHANGED <<claim, journal, lost, fees>>
Release == /\ claim \in {"old", "orphan"} /\ Fault # "stalled"
           /\ claim' = "free" /\ UNCHANGED <<due, journal, lost, fees>>

Refusal == /\ due /\ journal = "old" /\ claim \in {"old","orphan","settled"}
           /\ journal' = IF Fault = "drop" THEN "none" ELSE journal
           /\ UNCHANGED <<due, claim, lost, fees>>
Register == /\ claim = "free" /\ journal = "old" /\ Fault # "wait"
            /\ (due \/ Fault = "early")
            /\ (Carried \subseteq visible \/ Fault = "skipInput")
            /\ (Fault # "allRequired" \/ visible = Pool)
            /\ claim' = "reply" /\ UNCHANGED <<due, journal, lost, fees>>
LoseReply == /\ claim = "reply" /\ ~lost /\ lost' = TRUE
             /\ claim' = "orphan" /\ UNCHANGED <<due, journal, fees>>
Record == /\ claim = "reply" /\ claim' = "new" /\ journal' = "new"
          /\ UNCHANGED <<due, lost, fees>>

Settle(id) == /\ claim = id /\ journal = id
              /\ claim' = "settled" /\ fees' = fees + 1
              /\ UNCHANGED <<due, journal, lost>>
Verify == /\ claim = "settled" /\ journal # "none"
          /\ (history \/ Fault = "skipSettlement")
          /\ claim' = "verified" /\ journal' = "none"
          /\ UNCHANGED <<due, lost, fees>>
RepeatChunk == /\ Fault = "repeat" /\ claim = "verified" /\ lost /\ fees = 1
               /\ fees' = 2 /\ UNCHANGED <<due, claim, journal, lost>>

Step == Due \/ Release \/ Refusal \/ Register \/ LoseReply \/ Record \/
        Settle("old") \/ Settle("new") \/ Verify \/ RepeatChunk
Next == (Step /\ UNCHANGED <<visible, history>>) \/ IndexInputs \/ IndexSettlement \/ UNCHANGED allVars
Spec == Init /\ [][Next]_allVars /\ WF_vars(Due) /\ WF_vars(Release) /\ WF_vars(Register)
        /\ WF_allVars(IndexInputs) /\ WF_allVars(IndexSettlement)
        /\ WF_vars(Record) /\ WF_vars(Settle("new")) /\ WF_vars(Verify)
TypeOK == /\ claim \in {"old","free","reply","orphan","new","settled","verified"}
          /\ journal \in {"old","new","none"} /\ {due,lost,history} \subseteq BOOLEAN /\ fees \in Nat
          /\ visible \subseteq Pool
Durable == /\ ((journal = "none") <=> (claim = "verified"))
           /\ (claim = "verified" => history)
           /\ (claim \in {"old","free","reply","orphan"} => journal = "old")
           /\ (claim = "new" => journal = "new")
Scheduled == claim \in {"reply","orphan","new"} => (due /\ Carried \subseteq visible)
SingleCharge == fees <= 1
Progress == <>(claim = "verified")
====
