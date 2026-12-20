package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	"gopkg.in/yaml.v3"
)

// HandleAddonProxies handles CRUD operations for addon proxy entries.
//
//	GET    /admin/addon-proxies          → list all entries (enabled and disabled)
//	POST   /admin/addon-proxies          → add a new entry
//	PUT    /admin/addon-proxies?name=X   → replace an existing entry by name
//	DELETE /admin/addon-proxies?name=X   → remove an entry by name
func (ah *AdminHandler) HandleAddonProxies(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetAddonProxies(w, r)
	case http.MethodPost:
		ah.handleAddAddonProxy(w, r)
	case http.MethodPut:
		ah.handleUpdateAddonProxy(w, r)
	case http.MethodDelete:
		ah.handleDeleteAddonProxy(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// HandleAddonProxyTest performs a connectivity test against the backend of a named
// addon proxy entry. It issues an internal GET to http://<host>:<port>/ with a
// 3-second timeout and returns whether the connection succeeded together with the
// HTTP response code (if one was received).
//
//	GET /admin/addon-proxies/test?name=X
func (ah *AdminHandler) HandleAddonProxyTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	name := r.URL.Query().Get("name")
	if name == "" {
		http.Error(w, "Missing ?name= query parameter", http.StatusBadRequest)
		return
	}

	// Find the entry in the current in-memory config (or re-read from disk).
	ah.addonsMu.Lock()
	var entry *AddonProxyEntry
	if ah.addonsConfig != nil {
		for i := range ah.addonsConfig.Proxies {
			if ah.addonsConfig.Proxies[i].Name == name {
				e := ah.addonsConfig.Proxies[i]
				entry = &e
				break
			}
		}
	}
	ah.addonsMu.Unlock()

	if entry == nil {
		http.Error(w, fmt.Sprintf("Addon proxy %q not found", name), http.StatusNotFound)
		return
	}

	targetURL := fmt.Sprintf("http://%s:%d/", entry.Host, entry.Port)

	client := &http.Client{
		Timeout: 3 * time.Second,
		// Do not follow redirects — we just want to know if the backend is reachable.
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	resp, err := client.Get(targetURL)
	if err != nil {
		log.Printf("Admin: addon proxy test %q → %s: %v", name, targetURL, err)
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success":     false,
			"status_code": 0,
			"error":       err.Error(),
			"url":         targetURL,
		})
		return
	}
	defer resp.Body.Close()

	log.Printf("Admin: addon proxy test %q → %s: HTTP %d", name, targetURL, resp.StatusCode)
	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":     true,
		"status_code": resp.StatusCode,
		"error":       "",
		"url":         targetURL,
	})
}

// HandleAddonProxiesRestart triggers a server restart (addon proxy config is already
// persisted on each add/edit/delete, so no save step is needed here).
func (ah *AdminHandler) HandleAddonProxiesRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	ah.restartServer()
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": "Server is restarting...",
		"restart": true,
	})
}

// addonProxyJSON is the JSON representation sent to / received from the admin UI.
// It mirrors AddonProxyEntry but uses json tags and omits internal fields.
type addonProxyJSON struct {
	Name          string   `json:"name"`
	Enabled       bool     `json:"enabled"`
	Host          string   `json:"host"`
	Port          int      `json:"port"`
	StripPrefix   bool     `json:"strip_prefix"`
	RequireAdmin  bool     `json:"require_admin"`
	RewriteOrigin bool     `json:"rewrite_origin"`
	AllowedIPs    []string `json:"allowed_ips"`
	RateLimit     int      `json:"rate_limit"`
	// Computed field returned by GET — not stored in YAML
	Path string `json:"path,omitempty"`
}

func entryToJSON(e AddonProxyEntry) addonProxyJSON {
	ips := e.AllowedIPs
	if ips == nil {
		ips = []string{}
	}
	return addonProxyJSON{
		Name:          e.Name,
		Enabled:       e.Enabled,
		Host:          e.Host,
		Port:          e.Port,
		StripPrefix:   e.StripPrefix,
		RequireAdmin:  e.RequireAdmin,
		RewriteOrigin: e.RewriteOrigin,
		AllowedIPs:    ips,
		RateLimit:     e.RateLimit,
		Path:          "/addon/" + e.Name + "/",
	}
}

func jsonToEntry(j addonProxyJSON) AddonProxyEntry {
	return AddonProxyEntry{
		Name:          j.Name,
		Enabled:       j.Enabled,
		Host:          j.Host,
		Port:          j.Port,
		StripPrefix:   j.StripPrefix,
		RequireAdmin:  j.RequireAdmin,
		RewriteOrigin: j.RewriteOrigin,
		AllowedIPs:    j.AllowedIPs,
		RateLimit:     j.RateLimit,
	}
}

// handleGetAddonProxies returns the full list of addon proxy entries as JSON.
// It always re-reads from disk so edits made via the admin UI are immediately visible.
func (ah *AdminHandler) handleGetAddonProxies(w http.ResponseWriter, r *http.Request) {
	path := ah.addonsConfigPath
	if path == "" {
		path = ah.getConfigPath("addons.yaml")
	}

	cfg, err := LoadAddonProxiesConfig(path)
	if err != nil {
		// File may not exist yet — return empty list
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode([]addonProxyJSON{})
		return
	}

	// Keep in-memory copy in sync
	ah.addonsMu.Lock()
	ah.addonsConfig = cfg
	ah.addonsMu.Unlock()

	result := make([]addonProxyJSON, 0, len(cfg.Proxies))
	for _, e := range cfg.Proxies {
		result = append(result, entryToJSON(e))
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(result)
}

// handleAddAddonProxy adds a new proxy entry and persists addons.yaml.
func (ah *AdminHandler) handleAddAddonProxy(w http.ResponseWriter, r *http.Request) {
	var req addonProxyJSON
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	ah.addonsMu.Lock()
	defer ah.addonsMu.Unlock()

	if ah.addonsConfig == nil {
		ah.addonsConfig = &AddonProxiesConfig{}
	}

	// Check for duplicate name
	for _, e := range ah.addonsConfig.Proxies {
		if e.Name == req.Name {
			http.Error(w, fmt.Sprintf("Addon proxy with name %q already exists", req.Name), http.StatusConflict)
			return
		}
	}

	newEntry := jsonToEntry(req)

	// Validate the new entry
	all := append(ah.addonsConfig.Proxies, newEntry)
	if err := validateAddonProxies(all); err != nil {
		http.Error(w, fmt.Sprintf("Validation error: %v", err), http.StatusBadRequest)
		return
	}

	ah.addonsConfig.Proxies = all

	if err := ah.saveAddonsConfig(); err != nil {
		http.Error(w, fmt.Sprintf("Failed to save addons.yaml: %v", err), http.StatusInternalServerError)
		return
	}

	// Apply the new proxy to the live routing table immediately (no restart needed).
	if newEntry.Enabled && ah.addonRouter != nil {
		newEntry.adminConfig = &ah.config.Admin
		if ap, err := NewAddonProxy(&newEntry); err == nil {
			ah.addonRouter.Register(ap)
		} else {
			log.Printf("Admin: warning — could not initialise live route for addon proxy %q: %v", newEntry.Name, err)
		}
	}

	log.Printf("Admin: added addon proxy %q (enabled=%v, require_admin=%v)", newEntry.Name, newEntry.Enabled, newEntry.RequireAdmin)

	resp := map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Addon proxy %q added and applied immediately.", newEntry.Name),
		"proxy":   entryToJSON(newEntry),
	}
	// Installing the skimmer addon turns its feed on (addon_skimmer_feed.go).
	if newEntry.Name == skimmerAddonName {
		note, warnings := ah.skimmerFeedForAddon(true, newEntry.Host, newEntry.Port)
		resp["message"] = withSkimmerFeedNote(resp["message"].(string), note, warnings)
		resp["skimmer_feed"] = ah.config.SkimmerFeedEnabled()
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(resp)
}

// handleUpdateAddonProxy replaces an existing proxy entry by name.
func (ah *AdminHandler) handleUpdateAddonProxy(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if name == "" {
		http.Error(w, "Missing ?name= query parameter", http.StatusBadRequest)
		return
	}

	var req addonProxyJSON
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	ah.addonsMu.Lock()
	defer ah.addonsMu.Unlock()

	if ah.addonsConfig == nil {
		http.Error(w, "No addon proxies configured", http.StatusNotFound)
		return
	}

	idx := -1
	for i, e := range ah.addonsConfig.Proxies {
		if e.Name == name {
			idx = i
			break
		}
	}
	if idx == -1 {
		http.Error(w, fmt.Sprintf("Addon proxy %q not found", name), http.StatusNotFound)
		return
	}

	updated := jsonToEntry(req)
	// If the name changed, check for conflicts
	if updated.Name != name {
		for i, e := range ah.addonsConfig.Proxies {
			if i != idx && e.Name == updated.Name {
				http.Error(w, fmt.Sprintf("Addon proxy with name %q already exists", updated.Name), http.StatusConflict)
				return
			}
		}
	}

	// Build the new list and validate
	newList := make([]AddonProxyEntry, len(ah.addonsConfig.Proxies))
	copy(newList, ah.addonsConfig.Proxies)
	newList[idx] = updated

	if err := validateAddonProxies(newList); err != nil {
		http.Error(w, fmt.Sprintf("Validation error: %v", err), http.StatusBadRequest)
		return
	}

	ah.addonsConfig.Proxies = newList

	if err := ah.saveAddonsConfig(); err != nil {
		http.Error(w, fmt.Sprintf("Failed to save addons.yaml: %v", err), http.StatusInternalServerError)
		return
	}

	// Apply the updated proxy to the live routing table immediately.
	// If the entry is now disabled, deregister it; otherwise update/register it.
	if ah.addonRouter != nil {
		if updated.Enabled {
			updated.adminConfig = &ah.config.Admin
			if ap, err := NewAddonProxy(&updated); err == nil {
				ah.addonRouter.Update(name, ap)
			} else {
				log.Printf("Admin: warning — could not initialise live route for addon proxy %q: %v", updated.Name, err)
			}
		} else {
			// Proxy was disabled — remove both old and new name routes
			ah.addonRouter.Deregister(name)
			if updated.Name != name {
				ah.addonRouter.Deregister(updated.Name)
			}
		}
	}

	// Tear down any Home Assistant entities that are now orphaned: the addon was
	// disabled, or it was renamed and its entities live under the old name.
	// Retained discovery configs outlive the addon otherwise, leaving a ghost
	// device in Home Assistant forever.
	if !updated.Enabled || updated.Name != name {
		go ah.purgeAddonHAEntities(name)
	}

	log.Printf("Admin: updated addon proxy %q (enabled=%v, require_admin=%v)", updated.Name, updated.Enabled, updated.RequireAdmin)

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Addon proxy %q updated and applied immediately.", updated.Name),
		"proxy":   entryToJSON(updated),
	})
}

// handleDeleteAddonProxy removes a proxy entry by name.
func (ah *AdminHandler) handleDeleteAddonProxy(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if name == "" {
		http.Error(w, "Missing ?name= query parameter", http.StatusBadRequest)
		return
	}

	ah.addonsMu.Lock()
	defer ah.addonsMu.Unlock()

	if ah.addonsConfig == nil {
		http.Error(w, "No addon proxies configured", http.StatusNotFound)
		return
	}

	idx := -1
	for i, e := range ah.addonsConfig.Proxies {
		if e.Name == name {
			idx = i
			break
		}
	}
	if idx == -1 {
		http.Error(w, fmt.Sprintf("Addon proxy %q not found", name), http.StatusNotFound)
		return
	}

	ah.addonsConfig.Proxies = append(ah.addonsConfig.Proxies[:idx], ah.addonsConfig.Proxies[idx+1:]...)

	if err := ah.saveAddonsConfig(); err != nil {
		http.Error(w, fmt.Sprintf("Failed to save addons.yaml: %v", err), http.StatusInternalServerError)
		return
	}

	// Remove the proxy from the live routing table immediately.
	if ah.addonRouter != nil {
		ah.addonRouter.Deregister(name)
	}

	// Clear the Home Assistant entities and retained topics the addon left
	// behind, so it disappears from Home Assistant rather than lingering as an
	// unavailable ghost device.
	go ah.purgeAddonHAEntities(name)

	log.Printf("Admin: deleted addon proxy %q", name)

	resp := map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Addon proxy %q deleted and removed immediately.", name),
	}
	// Removing the skimmer addon turns its feed off (addon_skimmer_feed.go).
	if name == skimmerAddonName {
		note, _ := ah.skimmerFeedForAddon(false, "", 0)
		resp["message"] = withSkimmerFeedNote(resp["message"].(string), note, nil)
		resp["skimmer_feed"] = ah.config.SkimmerFeedEnabled()
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(resp)
}

// EnabledAddonEntries returns a snapshot of the currently-enabled addon proxy
// entries. The MQTT ingest listener calls this on every request to decide which
// container hostnames may publish, so an addon installed or removed through the
// admin API takes effect immediately with no restart and no extra configuration.
func (ah *AdminHandler) EnabledAddonEntries() []AddonProxyEntry {
	ah.addonsMu.RLock()
	defer ah.addonsMu.RUnlock()

	if ah.addonsConfig == nil {
		return nil
	}
	out := make([]AddonProxyEntry, 0, len(ah.addonsConfig.Proxies))
	for _, e := range ah.addonsConfig.Proxies {
		if e.Enabled {
			out = append(out, e)
		}
	}
	return out
}

// SetAddonHARegistry attaches the addon Home Assistant entity registry so that
// removing or disabling an addon also tears down the entities it declared.
func (ah *AdminHandler) SetAddonHARegistry(r *AddonHARegistry) {
	ah.addonHARegistry = r
}

// purgeAddonHAEntities clears the Home Assistant entities an addon declared.
//
// Always call this in a goroutine from the addon admin handlers: they hold
// addonsMu for the whole request, and purging performs retained-message
// publishes to the broker, which must not run under that lock.
func (ah *AdminHandler) purgeAddonHAEntities(name string) {
	if ah.addonHARegistry != nil {
		ah.addonHARegistry.PurgeAddon(name)
	}
}

// saveAddonsConfig serialises ah.addonsConfig to addons.yaml (with timestamped backup).
// Caller must hold ah.addonsMu (write lock).
func (ah *AdminHandler) saveAddonsConfig() error {
	path := ah.addonsConfigPath
	if path == "" {
		path = ah.getConfigPath("addons.yaml")
	}

	// Backup existing file
	if _, err := os.Stat(path); err == nil {
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", path, timestamp)
		if err := os.Rename(path, backupPath); err != nil {
			log.Printf("Warning: Failed to backup addons.yaml: %v", err)
		} else {
			log.Printf("Backed up addons.yaml to %s", backupPath)
		}
	}

	data, err := yaml.Marshal(ah.addonsConfig)
	if err != nil {
		return fmt.Errorf("marshal addons config: %w", err)
	}

	if err := os.WriteFile(path, data, 0644); err != nil {
		return fmt.Errorf("write addons.yaml: %w", err)
	}

	return nil
}
