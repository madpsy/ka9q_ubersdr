package main

// addon_skimmer_feed.go — installing the skimmer addon turns its feed on.
//
// manage_addons.sh installs an addon by running its install script and then
// registering its proxy (POST /admin/addon-proxies); removing one deletes the
// proxy (DELETE). For the skimmer addon those two calls also switch
// skimmer_feed in config.yaml, and apply it at once (applySkimmerFeed), so a
// freshly installed skimmer's spots arrive with no further step and no
// restart, and a removed one's feed is not left reconnecting to nothing.
//
// Only adding and deleting do this. Updating the proxy (PUT, which is how
// manage_addons.sh updates an installed addon, and how its enable switch
// works) leaves the feed alone, so an operator who has turned the feed off
// keeps it off; the config page's skimmer_feed.enabled is the switch for that.

import (
	"fmt"
	"log"
	"net"
	"strconv"
	"strings"
)

// skimmerAddonName is the skimmer addon's proxy name in addons.json. The
// feed's default URL (skimmerFeedDefaultURL) names its container the same.
const skimmerAddonName = "skimmer"

// skimmerFeedURLFor is the skimmer's feed at a proxy's host and port: the
// skimmer serves /api/feed on the port of its web UI.
func skimmerFeedURLFor(host string, port int) string {
	return "http://" + net.JoinHostPort(host, strconv.Itoa(port)) + "/api/feed"
}

// skimmerFeedForAddon writes skimmer_feed for the skimmer addon being added
// (on, at its host and port) or deleted (off, URL kept) to config.yaml and
// applies it to the running server. It returns a sentence for the reply,
// and the overlap warnings when the feed is now on. A failure is reported in
// the sentence, never as an error: the proxy change itself has succeeded.
func (ah *AdminHandler) skimmerFeedForAddon(on bool, host string, port int) (string, []string) {
	updates := map[string]interface{}{"skimmer_feed.enabled": on}
	settings := skimmerFeedSettings{Enabled: &on}
	if on {
		feedURL := skimmerFeedURLFor(host, port)
		updates["skimmer_feed.url"] = feedURL
		settings.URL = &feedURL
	}

	if _, _, err := ah.patchConfigFile(updates); err != nil {
		log.Printf("Admin: skimmer addon: could not write skimmer_feed to config.yaml: %v", err)
		if on {
			return "The skimmer feed could not be turned on (" + err.Error() + "): set skimmer_feed.enabled on the config page.", nil
		}
		return "The skimmer feed could not be turned off (" + err.Error() + "): clear skimmer_feed.enabled on the config page.", nil
	}

	changed, warnings := ah.applySkimmerFeedLive(settings)
	switch {
	case on && changed:
		log.Printf("Admin: skimmer addon added: skimmer feed on (%s)", *settings.URL)
		return fmt.Sprintf("Skimmer feed turned on (%s), no restart needed.", *settings.URL), warnings
	case on:
		return "Skimmer feed already on.", warnings
	case changed:
		log.Printf("Admin: skimmer addon deleted: skimmer feed off")
		return "Skimmer feed turned off.", nil
	default:
		return "Skimmer feed already off.", nil
	}
}

// withSkimmerFeedNote adds the feed's sentence, and any warnings, to a proxy
// reply's message, which manage_addons.sh prints as it is.
func withSkimmerFeedNote(msg, note string, warnings []string) string {
	parts := []string{msg, note}
	for _, w := range warnings {
		parts = append(parts, "Warning: "+w)
	}
	return strings.Join(parts, " ")
}
