// Code generated from a JSON Schema. DO NOT EDIT.

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strings"
	"unicode/utf8"
)

// ParsePayment checks everything that the schema says, then decodes. The error lists every mistake with its place.
func ParsePayment(data []byte) (value Payment, err error) {
	if err = validate(data, check8); err == nil {
		err = json.Unmarshal(data, &value)
	}
	return
}

type PaymentCurrency string

const (
	PaymentCurrencyUsd PaymentCurrency = "usd"
	PaymentCurrencyEur PaymentCurrency = "eur"
)

type CardKind string

const (
	CardKindCard CardKind = "card"
)

type Card struct {
	Kind   CardKind `json:"kind"`
	Number string   `json:"number"`
	// Extra has all other keys, so that writing the value again loses nothing
	Extra map[string]json.RawMessage `json:"-"`
}

func (x *Card) UnmarshalJSON(data []byte) error {
	return readObject(data, []string{"kind", "number"}, []any{&x.Kind, &x.Number}, new(map[string]json.RawMessage))
}

func (x Card) MarshalJSON() ([]byte, error) {
	return writeObject([]member{{"kind", x.Kind, false}, {"number", x.Number, false}}, map[string]json.RawMessage{})
}

type BankKind string

const (
	BankKindBank BankKind = "bank"
)

type Bank struct {
	Kind BankKind `json:"kind"`
	Iban string   `json:"iban"`
	// Extra has all other keys, so that writing the value again loses nothing
	Extra map[string]json.RawMessage `json:"-"`
}

func (x *Bank) UnmarshalJSON(data []byte) error {
	return readObject(data, []string{"kind", "iban"}, []any{&x.Kind, &x.Iban}, new(map[string]json.RawMessage))
}

func (x Bank) MarshalJSON() ([]byte, error) {
	return writeObject([]member{{"kind", x.Kind, false}, {"iban", x.Iban, false}}, map[string]json.RawMessage{})
}

// PaymentMethod is one of these: the field that isn't nil
type PaymentMethod struct {
	Card   *Card
	Bank   *Bank
	String *string
}

func (x *PaymentMethod) UnmarshalJSON(data []byte) error {
	*x = PaymentMethod{}
	if string(data) == "null" {
		return nil
	}
	switch {
	case fits(data, check1):
		return json.Unmarshal(data, &x.Card)
	case fits(data, check4):
		return json.Unmarshal(data, &x.Bank)
	case fits(data, check7):
		return json.Unmarshal(data, &x.String)
	}
	return fmt.Errorf("no type of PaymentMethod fits")
}

func (x PaymentMethod) MarshalJSON() ([]byte, error) {
	switch {
	case x.Card != nil:
		return json.Marshal(x.Card)
	case x.Bank != nil:
		return json.Marshal(x.Bank)
	case x.String != nil:
		return json.Marshal(x.String)
	}
	return []byte("null"), nil
}

// Payment: Payment
type Payment struct {
	Amount   int64                       `json:"amount"`
	Currency *PaymentCurrency            `json:"currency,omitempty"`
	Note     Nullable[string]            `json:"note,omitempty"`
	Tags     *[]string                   `json:"tags,omitempty"`
	Method   PaymentMethod               `json:"method"`
	Meta     *map[string]json.RawMessage `json:"meta,omitempty"`
	Refund   *Payment                    `json:"refund,omitempty"`
	// Extra has all other keys, so that writing the value again loses nothing
	Extra map[string]json.RawMessage `json:"-"`
}

func (x *Payment) UnmarshalJSON(data []byte) error {
	return readObject(data, []string{"amount", "currency", "note", "tags", "method", "meta", "refund"}, []any{&x.Amount, &x.Currency, &x.Note, &x.Tags, &x.Method, &x.Meta, &x.Refund}, new(map[string]json.RawMessage))
}

func (x Payment) MarshalJSON() ([]byte, error) {
	return writeObject([]member{{"amount", x.Amount, false}, {"currency", x.Currency, x.Currency == nil}, {"note", x.Note, !x.Note.IsSet}, {"tags", x.Tags, x.Tags == nil}, {"method", x.Method, false}, {"meta", x.Meta, x.Meta == nil}, {"refund", x.Refund, x.Refund == nil}}, map[string]json.RawMessage{})
}

var pattern1 = regexp.MustCompile("^[0-9]{16}$")

var pattern2 = regexp.MustCompile("^tok_")

var pattern3 = regexp.MustCompile("^x-")

func check2(v any, at string, e *mistakes) {
	isOneOf(v, at, e, "[\"card\"]")
}

func check3(v any, at string, e *mistakes) {
	isType(v, at, e, "string")
	matchesPattern(v, at, e, pattern1)
}

func check1(v any, at string, e *mistakes) {
	isType(v, at, e, "object")
	properties(v, at, e, map[string]check{"kind": check2, "number": check3}, []pattern{}, never)
	required(v, at, e, []string{"kind", "number"})
}

func check5(v any, at string, e *mistakes) {
	isOneOf(v, at, e, "[\"bank\"]")
}

func check6(v any, at string, e *mistakes) {
	isType(v, at, e, "string")
}

func check4(v any, at string, e *mistakes) {
	isType(v, at, e, "object")
	properties(v, at, e, map[string]check{"kind": check5, "iban": check6}, []pattern{}, never)
	required(v, at, e, []string{"kind", "iban"})
}

func check7(v any, at string, e *mistakes) {
	isType(v, at, e, "string")
	matchesPattern(v, at, e, pattern2)
}

func check9(v any, at string, e *mistakes) {
	isType(v, at, e, "integer")
	number(v, at, e, "minimum", "1")
}

func check10(v any, at string, e *mistakes) {
	isOneOf(v, at, e, "[\"usd\",\"eur\"]")
}

func check11(v any, at string, e *mistakes) {
	isType(v, at, e, "string", "null")
	length(v, at, e, 0, 10)
}

func check13(v any, at string, e *mistakes) {
	isType(v, at, e, "string")
}

func check12(v any, at string, e *mistakes) {
	isType(v, at, e, "array")
	items(v, at, e, []check{}, check13)
	unique(v, at, e)
}

func check15(v any, at string, e *mistakes) {
	check1(v, at, e)
}

func check16(v any, at string, e *mistakes) {
	check4(v, at, e)
}

func check14(v any, at string, e *mistakes) {
	matches(v, at, e, 1, 1, check15, check16, check7)
}

func check18(v any, at string, e *mistakes) {
	isType(v, at, e, "string")
}

func check19(v any, at string, e *mistakes) {
	isType(v, at, e, "number")
}

func check17(v any, at string, e *mistakes) {
	isType(v, at, e, "object")
	properties(v, at, e, map[string]check{}, []pattern{{pattern3, check18}}, check19)
}

func check20(v any, at string, e *mistakes) {
	check8(v, at, e)
}

func check8(v any, at string, e *mistakes) {
	isType(v, at, e, "object")
	properties(v, at, e, map[string]check{"amount": check9, "currency": check10, "note": check11, "tags": check12, "method": check14, "meta": check17, "refund": check20}, []pattern{}, never)
	required(v, at, e, []string{"amount", "method"})
}

// Nullable is for a property that may be null, and may also be left out
type Nullable[T any] struct {
	IsSet bool
	Value *T
}

func (x *Nullable[T]) UnmarshalJSON(data []byte) error {
	x.IsSet = true
	return json.Unmarshal(data, &x.Value)
}
func (x Nullable[T]) MarshalJSON() ([]byte, error) { return json.Marshal(x.Value) }

type mistakes struct{ list []string }
type check = func(v any, at string, e *mistakes)
type pattern struct {
	keys  *regexp.Regexp
	check check
}
type member struct {
	key     string
	value   any
	isUnset bool
}

func (e *mistakes) add(at, format string, args ...any) {
	if at == "" {
		at = "the value"
	}
	e.list = append(e.list, at+" "+fmt.Sprintf(format, args...))
}

func decode(data []byte) (v any, err error) {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	err = d.Decode(&v)
	return
}

func validate(data []byte, c check) error {
	if !json.Valid(data) {
		return json.Unmarshal(data, new(any))
	}
	v, err := decode(data)
	if err != nil {
		return err
	}
	var e mistakes
	if c(v, "", &e); len(e.list) > 0 {
		return fmt.Errorf("not valid:\n- %s", strings.Join(e.list, "\n- "))
	}
	return nil
}

func fits(data []byte, c check) bool {
	v, err := decode(data)
	return err == nil && ok(v, c)
}

func ok(v any, c check) bool {
	var e mistakes
	c(v, "", &e)
	return len(e.list) == 0
}

// readObject takes each key as it is written (encoding/json alone also takes "NAME" for "name")
func readObject[T any](data []byte, keys []string, fields []any, extra *map[string]T) error {
	var all map[string]json.RawMessage
	if err := json.Unmarshal(data, &all); err != nil {
		return err
	}
	for i, key := range keys {
		if raw, isThere := all[key]; isThere {
			if err := json.Unmarshal(raw, fields[i]); err != nil {
				return fmt.Errorf("%s: %w", key, err)
			}
			delete(all, key)
		}
	}
	*extra = nil
	for key, raw := range all {
		var value T
		if err := json.Unmarshal(raw, &value); err != nil {
			return fmt.Errorf("%s: %w", key, err)
		}
		if *extra == nil {
			*extra = map[string]T{}
		}
		(*extra)[key] = value
	}
	return nil
}

func writeObject[T any](members []member, extra map[string]T) ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	write := func(key string, value any) error {
		if b.Len() > 1 {
			b.WriteByte(',')
		}
		k, err := json.Marshal(key)
		if err != nil {
			return err
		}
		v, err := json.Marshal(value)
		b.Write(k)
		b.WriteByte(':')
		b.Write(v)
		return err
	}
	for _, m := range members {
		if !m.isUnset {
			if err := write(m.key, m.value); err != nil {
				return nil, err
			}
		}
	}
	for key, value := range extra {
		if err := write(key, value); err != nil {
			return nil, err
		}
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

func join(at, key string) string {
	if at == "" {
		return key
	}
	return at + "." + key
}

func rat(n json.Number) *big.Rat {
	r, _ := new(big.Rat).SetString(string(n))
	return r
}

func typeOf(v any) string {
	switch v := v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case string:
		return "string"
	case json.Number:
		if r := rat(v); r != nil && r.IsInt() {
			return "integer"
		}
		return "number"
	case []any:
		return "array"
	}
	return "object"
}

func isType(v any, at string, e *mistakes, types ...string) {
	is := typeOf(v)
	for _, t := range types {
		if t == is || (t == "number" && is == "integer") {
			return
		}
	}
	e.add(at, "must be of type %s, not %s", strings.Join(types, " or "), is)
}

func same(a, b any) bool {
	switch a := a.(type) {
	case json.Number:
		b, isNumber := b.(json.Number)
		return isNumber && rat(a).Cmp(rat(b)) == 0
	case []any:
		b, isList := b.([]any)
		if !isList || len(a) != len(b) {
			return false
		}
		for i := range a {
			if !same(a[i], b[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		b, isMap := b.(map[string]any)
		if !isMap || len(a) != len(b) {
			return false
		}
		for key, value := range a {
			if other, isThere := b[key]; !isThere || !same(value, other) {
				return false
			}
		}
		return true
	}
	switch b.(type) {
	case []any, map[string]any:
		return false
	}
	return a == b
}

func isOneOf(v any, at string, e *mistakes, values string) {
	list, _ := decode([]byte(values))
	for _, value := range list.([]any) {
		if same(v, value) {
			return
		}
	}
	e.add(at, "must be one of %s", values)
}

func anything(v any, at string, e *mistakes) {}
func never(v any, at string, e *mistakes)    { e.add(at, "isn't allowed") }

func all(checks ...check) check {
	return func(v any, at string, e *mistakes) {
		for _, c := range checks {
			c(v, at, e)
		}
	}
}

func matches(v any, at string, e *mistakes, min, max int, checks ...check) {
	n := 0
	for _, c := range checks {
		if ok(v, c) {
			n++
		}
	}
	if n < min {
		e.add(at, "fits none of the %d options", len(checks))
	} else if n > max {
		e.add(at, "fits %d options, and only %d may", n, max)
	}
}

func conditional(v any, at string, e *mistakes, test, then, otherwise check) {
	if ok(v, test) {
		then(v, at, e)
	} else {
		otherwise(v, at, e)
	}
}

func number(v any, at string, e *mistakes, rule, limit string) {
	n, isNumber := v.(json.Number)
	if !isNumber {
		return
	}
	a, b := rat(n), rat(json.Number(limit))
	good := true
	switch rule {
	case "minimum":
		good = a.Cmp(b) >= 0
	case "maximum":
		good = a.Cmp(b) <= 0
	case "exclusiveMinimum":
		good = a.Cmp(b) > 0
	case "exclusiveMaximum":
		good = a.Cmp(b) < 0
	case "multipleOf":
		good = b.Sign() == 0 || new(big.Rat).Quo(a, b).IsInt()
	}
	if !good {
		e.add(at, "breaks the rule %s %s", rule, limit)
	}
}

func inRange(n, min, max int) bool { return n >= min && (max < 0 || n <= max) }

func length(v any, at string, e *mistakes, min, max int) {
	if s, isString := v.(string); isString && !inRange(utf8.RuneCountInString(s), min, max) {
		e.add(at, "has the wrong length")
	}
}

func matchesPattern(v any, at string, e *mistakes, r *regexp.Regexp) {
	if s, isString := v.(string); isString && !r.MatchString(s) {
		e.add(at, "must match %s", r)
	}
}

func size(v any, at string, e *mistakes, kind string, min, max int) {
	n := -1
	if list, isList := v.([]any); isList && kind == "array" {
		n = len(list)
	} else if object, isObject := v.(map[string]any); isObject && kind == "object" {
		n = len(object)
	}
	if n >= 0 && !inRange(n, min, max) {
		e.add(at, "has the wrong number of members")
	}
}

func properties(v any, at string, e *mistakes, known map[string]check, patterns []pattern, others check) {
	object, _ := v.(map[string]any)
	for key, value := range object {
		c, isKnown := known[key]
		if isKnown {
			c(value, join(at, key), e)
		}
		for _, p := range patterns {
			if p.keys.MatchString(key) {
				isKnown = true
				p.check(value, join(at, key), e)
			}
		}
		if !isKnown && others != nil {
			others(value, join(at, key), e)
		}
	}
}

func required(v any, at string, e *mistakes, keys []string) {
	if object, isObject := v.(map[string]any); isObject {
		for _, key := range keys {
			if _, isThere := object[key]; !isThere {
				e.add(join(at, key), "is required")
			}
		}
	}
}

func needs(keys []string) check {
	return func(v any, at string, e *mistakes) { required(v, at, e, keys) }
}

func dependent(v any, at string, e *mistakes, key string, c check) {
	if object, isObject := v.(map[string]any); isObject {
		if _, isThere := object[key]; isThere {
			c(v, at, e)
		}
	}
}

func propertyNames(v any, at string, e *mistakes, c check) {
	object, _ := v.(map[string]any)
	for key := range object {
		c(key, join(at, key), e)
	}
}

func items(v any, at string, e *mistakes, first []check, rest check) {
	list, _ := v.([]any)
	for i, item := range list {
		c := rest
		if i < len(first) {
			c = first[i]
		}
		c(item, fmt.Sprintf("%s[%d]", at, i), e)
	}
}

func unique(v any, at string, e *mistakes) {
	list, _ := v.([]any)
	for i := range list {
		for j := range i {
			if same(list[i], list[j]) {
				e.add(at, "has the same item twice")
				return
			}
		}
	}
}

func contains(v any, at string, e *mistakes, c check, min, max int) {
	if list, isList := v.([]any); isList {
		n := 0
		for _, item := range list {
			if ok(item, c) {
				n++
			}
		}
		if !inRange(n, min, max) {
			e.add(at, "has the wrong number of items of some kind")
		}
	}
}
