package types

const (
	// ModuleName defines the module name
	ModuleName = "ramp"

	// StoreKey defines the primary module store key
	StoreKey = ModuleName

	// MemStoreKey defines the in-memory store key
	MemStoreKey = "mem_ramp"
)

var (
	ParamsKey = []byte("p_ramp")
)

func KeyPrefix(p string) []byte {
	return []byte(p)
}
