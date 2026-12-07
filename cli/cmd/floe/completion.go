package main

import (
	"net"
	"strings"

	"github.com/spf13/cobra"
)

var listInterfaces = net.Interfaces

// Match the transfer engine's case-insensitive substring rule for --iface.
// Listing names never needs interface addresses or a connection to a peer.
// A comma list is completed at its last name: the prefix up to and including
// that comma is kept exactly as typed, because a shell offers only completions
// that begin with the word under the cursor, letter case included.
func completeIface(_ *cobra.Command, _ []string, toComplete string) ([]string, cobra.ShellCompDirective) {
	interfaces, err := listInterfaces()
	if err != nil {
		return nil, cobra.ShellCompDirectiveNoFileComp
	}
	prefix, last := "", toComplete
	if i := strings.LastIndex(toComplete, ","); i >= 0 {
		prefix, last = toComplete[:i+1], toComplete[i+1:]
	}
	var names []string
	match := strings.ToLower(last)
	for _, iface := range interfaces {
		if strings.Contains(strings.ToLower(iface.Name), match) {
			names = append(names, prefix+iface.Name)
		}
	}
	return names, cobra.ShellCompDirectiveNoFileComp
}
