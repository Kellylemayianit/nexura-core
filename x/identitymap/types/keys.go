package types

const (
	// ModuleName defines the module name
	ModuleName = "identitymap"

	// StoreKey defines the primary module store key
	StoreKey = ModuleName

	// MemStoreKey defines the in-memory store key
	MemStoreKey = "mem_identitymap"
)

var (
	ParamsKey = []byte("p_identitymap")
)

func KeyPrefix(p string) []byte {
	return []byte(p)
}
