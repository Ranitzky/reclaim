package reclaim

import (
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

const dateLayout = "2006-01-02"
const maxAmount = 999_999_999_999

//go:embed currencies.json
var currencyJSON []byte

var currencies = func() map[string]int {
	var values map[string]int
	if err := json.Unmarshal(currencyJSON, &values); err != nil {
		panic(err)
	}
	return values
}()

type details struct {
	Description string `json:"description"`
	Merchant    string `json:"merchant"`
	OrderNumber string `json:"orderNumber"`
	Carrier     string `json:"carrier"`
	Tracking    string `json:"tracking"`
	TrackingURL string `json:"trackingURL"`
	Notes       string `json:"notes"`
	Shipped     string `json:"shipped"`
	Currency    string `json:"currency"`
	Expected    *int64 `json:"expected"`
	FirstDays   *int   `json:"firstDays"`
}

type payment struct {
	ID     string `json:"id"`
	Amount int64  `json:"amount"`
	Date   string `json:"date"`
}

type attachment struct {
	ID   string `json:"id"`
	Hash string `json:"hash"`
	Name string `json:"name"`
	Type string `json:"type"`
}

type parcel struct {
	details
	ID               string       `json:"id"`
	Revision         string       `json:"revision"`
	State            string       `json:"state"`
	ClosedAt         string       `json:"closedAt,omitempty"`
	UnspecifiedFinal bool         `json:"unspecifiedFinal,omitempty"`
	CloseNote        string       `json:"closeNote,omitempty"`
	Paused           bool         `json:"paused"`
	RemindOn         string       `json:"remindOn,omitempty"`
	Payments         []payment    `json:"payments"`
	Attachments      []attachment `json:"attachments"`
}

type settings struct {
	Language   string `json:"language"`
	Zone       string `json:"zone"`
	FirstDays  int    `json:"firstDays"`
	RepeatDays int    `json:"repeatDays"`
	Hour       string `json:"hour"`
}

func validDay(value string) bool {
	day, err := time.Parse(dateLayout, value)
	return err == nil && day.Year() >= 1900 && day.Year() <= 9999
}

func validHex(value string, length int) bool {
	_, err := hex.DecodeString(value)
	return len(value) == length && err == nil && value == strings.ToLower(value)
}

func httpURL(value string) bool {
	u, err := url.Parse(value)
	return err == nil && u.Hostname() != "" && u.User == nil && (u.Scheme == "http" || u.Scheme == "https")
}

func validateDetails(d *details) error {
	d.Description = strings.TrimSpace(d.Description)
	if d.Description == "" || utf8.RuneCountInString(d.Description) > 200 {
		return invalid("description")
	}
	for _, field := range []string{d.Merchant, d.OrderNumber, d.Carrier, d.Tracking} {
		if utf8.RuneCountInString(field) > 200 {
			return invalid("details")
		}
	}
	if len(d.Notes) > 16000 || len(d.TrackingURL) > 2048 || (d.TrackingURL != "" && !httpURL(d.TrackingURL)) {
		return invalid("details")
	}
	if !validDay(d.Shipped) {
		return invalid("date")
	}
	if _, ok := currencies[d.Currency]; !ok {
		return invalid("currency")
	}
	if d.Expected != nil && (*d.Expected < 0 || *d.Expected > maxAmount) {
		return invalid("amount")
	}
	if d.FirstDays != nil && (*d.FirstDays < 0 || *d.FirstDays > 3650) {
		return invalid("schedule")
	}
	return nil
}

func validateParcel(p *parcel) error {
	if err := validateDetails(&p.details); err != nil {
		return err
	}
	if !validHex(p.ID, 32) || len(p.Attachments) > 100 || len(p.Payments) > 1000 {
		return invalid("parcel")
	}
	if p.UnspecifiedFinal && (p.State != "refunded" || p.Expected != nil) {
		return invalid("parcel")
	}
	if p.RemindOn != "" && !validDay(p.RemindOn) {
		return invalid("date")
	}
	switch p.State {
	case "open":
		if p.ClosedAt != "" || p.CloseNote != "" {
			return invalid("parcel")
		}
	case "refunded", "waived":
		if !validDay(p.ClosedAt) || len(p.CloseNote) > 16000 {
			return invalid("parcel")
		}
	default:
		return invalid("parcel")
	}
	paymentIDs := map[string]bool{}
	for _, entry := range p.Payments {
		if !validHex(entry.ID, 32) || paymentIDs[entry.ID] || !validDay(entry.Date) || entry.Amount < 1 || entry.Amount > maxAmount {
			return invalid("payment")
		}
		paymentIDs[entry.ID] = true
	}
	if p.received() > maxAmount {
		return invalid("amount")
	}
	attachmentIDs := map[string]bool{}
	for _, a := range p.Attachments {
		if !validHex(a.ID, 32) || attachmentIDs[a.ID] || !validHex(a.Hash, 64) || a.Name != cleanName(a.Name) || a.Name == "" || len(a.Name) > 255 || !acceptedType(a.Type) {
			return invalid("attachment")
		}
		attachmentIDs[a.ID] = true
	}
	return nil
}

func (p parcel) received() int64 {
	var amount int64
	for _, entry := range p.Payments {
		amount += entry.Amount
	}
	return amount
}

func (p parcel) outstanding() *int64 {
	if p.Expected == nil {
		return nil
	}
	amount := max(0, *p.Expected-p.received())
	return &amount
}

func (s settings) location() *time.Location {
	location, err := time.LoadLocation(s.Zone)
	if err != nil {
		return time.UTC
	}
	return location
}

func (s settings) day(now time.Time) string {
	return now.In(s.location()).Format(dateLayout)
}

func (s settings) at(day time.Time) time.Time {
	hour, _ := time.Parse("15:04", s.Hour)
	return time.Date(day.Year(), day.Month(), day.Day(), hour.Hour(), hour.Minute(), 0, 0, s.location())
}

func (p parcel) due(s settings) time.Time {
	day, _ := time.Parse(dateLayout, p.Shipped)
	days := s.FirstDays
	if p.FirstDays != nil {
		days = *p.FirstDays
	}
	return s.at(day.AddDate(0, 0, days))
}

func (p parcel) next(s settings, last time.Time) time.Time {
	due := p.due(s)
	if p.RemindOn != "" {
		day, _ := time.Parse(dateLayout, p.RemindOn)
		due = s.at(day)
	}
	if last.IsZero() {
		return due
	}
	recurring := s.at(last.In(s.location()).AddDate(0, 0, s.RepeatDays))
	if p.RemindOn != "" && due.After(last) {
		return due
	}
	if recurring.After(due) {
		return recurring
	}
	return due
}

func (p parcel) trackLink() string {
	if p.TrackingURL != "" || p.Tracking == "" {
		return p.TrackingURL
	}
	links := map[string]string{
		"DHL":    "https://www.dhl.de/de/privatkunden/dhl-sendungsverfolgung.html?piececode=",
		"Hermes": "https://www.myhermes.de/empfangen/sendungsverfolgung/sendungsinformation/#",
		"DPD":    "https://tracking.dpd.de/status/de_DE/parcel/",
		"GLS":    "https://www.gls-pakete.de/sendungsverfolgung?match=",
		"UPS":    "https://www.ups.com/track?tracknum=",
	}
	if base := links[p.Carrier]; base != "" {
		if strings.Contains(base, "?") {
			return base + url.QueryEscape(p.Tracking)
		}
		return base + url.PathEscape(p.Tracking)
	}
	return ""
}

type problem struct {
	status int
	code   string
}

func (p problem) Error() string { return p.code }

func invalid(code string) error { return problem{400, code} }

var (
	notFound = problem{404, "not_found"}
	conflict = problem{409, "conflict"}
)

func moneyString(amount int64, currency string, german bool) string {
	digits := currencies[currency]
	divisor := int64(1)
	for range digits {
		divisor *= 10
	}
	if digits == 0 {
		return fmt.Sprintf("%d %s", amount, currency)
	}
	separator := "."
	if german {
		separator = ","
	}
	return fmt.Sprintf("%d%s%0*d %s", amount/divisor, separator, digits, amount%divisor, currency)
}

func validateSettings(s settings) error {
	_, zoneError := time.LoadLocation(s.Zone)
	_, hourError := time.Parse("15:04", s.Hour)
	if zoneError != nil || s.Zone == "" || s.Zone == "Local" || hourError != nil || len(s.Hour) != 5 ||
		s.FirstDays < 0 || s.FirstDays > 3650 || s.RepeatDays < 1 || s.RepeatDays > 3650 ||
		(s.Language != "" && s.Language != "de" && s.Language != "en") {
		return invalid("schedule")
	}
	return nil
}

func asProblem(err error) problem {
	var p problem
	if errors.As(err, &p) {
		return p
	}
	return problem{500, "server"}
}
