package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestMonthlyTargetsAndRemindersSurvivePartialWritesAndRestart(t *testing.T) {
	f := testHost(t)
	save := func(version int, fields map[string]any, status int) {
		t.Helper()
		hostCall(t, f.desk.Client(), "PUT", f.desk.URL+"/api/plan", f.h.session, map[string]any{"baseVersion": version, "plan": fields}, status)
	}
	rule := map[string]any{"id": "rent", "kind": "expense", "label": "Rent", "category": "housing", "amountCents": 120000, "day": 1, "startMonth": "2026-12"}
	targets := map[string]any{"coffee": 4500, "Art supplies": 6000}
	save(0, map[string]any{"monthlyLimits": targets, "recurringEntries": []any{rule}}, 200)
	// A legacy client knows the forecasting fields and omits both new collections.
	save(1, map[string]any{"annualRate": 7.5, "cutFrequency": "month", "cutCents": 350}, 200)
	// Replaying the exact mutation must neither duplicate reminders nor bump the version.
	save(1, map[string]any{"cutFrequency": "month", "annualRate": 7.5, "cutCents": 350}, 200)
	save(0, map[string]any{"monthlyLimits": map[string]any{"coffee": 2}}, 409)
	for _, req := range []map[string]any{
		{"monthlyLimits": map[string]any{"coffee": 0}}, {"monthlyLimits": map[string]any{"income": 1200}},
		{"monthlyLimits": map[string]any{"__proto__": 1200}}, {"monthlyLimits": map[string]any{" bad ": 1}},
		{"monthlyLimits": map[string]any{"coffee": 0.5}}, {"recurringEntries": []any{rule, rule}},
		{"retirmentCents": 500},
	} {
		save(2, req, 400)
	}

	reopened, err := openLedger(f.h.dataDir)
	if err != nil {
		t.Fatal(err)
	}
	p := reopened.data.Plan
	if reopened.data.PlanVersion != 2 || p.AnnualRate != 7.5 || p.MonthlyLimits["Art supplies"] != 6000 || len(p.MonthlyLimits) != 2 || len(p.RecurringEntries) != 1 {
		t.Fatalf("partial write lost fields: %#v", p)
	}
	// Replacement maps remove deleted keys, including via failed-write rollback.
	originalPath := f.h.store.path
	f.h.store.path = filepath.Join(f.h.dataDir, "absent", "ledger")
	save(2, map[string]any{"monthlyLimits": map[string]any{"coffee": 5000}}, 500)
	if len(f.h.store.data.Plan.MonthlyLimits) != 2 || f.h.store.data.Plan.MonthlyLimits["coffee"] != 4500 {
		t.Fatal("failed save mutated active targets")
	}
	f.h.store.path = originalPath
	save(2, map[string]any{"monthlyLimits": map[string]any{"coffee": 5000}}, 200)
	save(3, map[string]any{"monthlyLimits": map[string]any{}, "recurringEntries": []any{}}, 200)
	if len(f.h.store.data.Plan.MonthlyLimits) != 0 || len(f.h.store.data.Plan.RecurringEntries) != 0 || f.h.store.data.Plan.AnnualRate != 7.5 {
		t.Fatal("explicit removal failed")
	}
}

func TestOlderLedgerDefaultsOptionalPlanCollections(t *testing.T) {
	dir := t.TempDir()
	state, err := openLedger(dir)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(state.data)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err = json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	delete(doc["plan"].(map[string]any), "monthlyLimits")
	delete(doc["plan"].(map[string]any), "recurringEntries")
	raw, err = json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	locked, err := protectPrivate(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(state.path, locked, 0600); err != nil {
		t.Fatal(err)
	}
	restored, err := openLedger(dir)
	if err != nil {
		t.Fatal(err)
	}
	if restored.data.Plan.MonthlyLimits == nil || restored.data.Plan.RecurringEntries == nil {
		t.Fatal("legacy collection defaults were not applied")
	}
}
