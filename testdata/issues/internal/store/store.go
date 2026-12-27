// Package store has one issue of each kind that the action shows.
package store

import (
	"context"
	. "os"
)

// Read returns the names of files.
func Read(paths []string, ctx context.Context) (names []string, err error) {
	for _, path := range paths {
		f, err := Open(path)
		if err != nil {
			return nil, err
		}

		defer f.Close()

		names = append(names, f.Name())
	}

	return
}
