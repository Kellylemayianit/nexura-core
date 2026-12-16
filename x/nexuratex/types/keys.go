package types

const (
	// ModuleName defines the module name
	ModuleName = "nexuratex"

	// StoreKey defines the primary module store key
	StoreKey = ModuleName

	// MemStoreKey defines the in-memory store key
	MemStoreKey = "mem_nexuratex"
)

var (
	ParamsKey = []byte("p_nexuratex")
)

func KeyPrefix(p string) []byte {
	return []byte(p)
}
