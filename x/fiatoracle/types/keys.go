package types

const (
	// ModuleName defines the module name
	ModuleName = "fiatoracle"

	// StoreKey defines the primary module store key
	StoreKey = ModuleName

	// MemStoreKey defines the in-memory store key
	MemStoreKey = "mem_fiatoracle"
)

var (
	ParamsKey = []byte("p_fiatoracle")
)

func KeyPrefix(p string) []byte {
	return []byte(p)
}
