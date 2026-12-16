package types

const (
	// ModuleName defines the module name
	ModuleName = "zoneregistry"

	// StoreKey defines the primary module store key
	StoreKey = ModuleName

	// MemStoreKey defines the in-memory store key
	MemStoreKey = "mem_zoneregistry"

	// Version defines the current version the IBC module supports
	Version = "zoneregistry-1"

	// PortID is the default port id that module binds to
	PortID = "zoneregistry"
)

var (
	ParamsKey = []byte("p_zoneregistry")
)

var (
	// PortKey defines the key to store the port ID in store
	PortKey = KeyPrefix("zoneregistry-port-")
)

func KeyPrefix(p string) []byte {
	return []byte(p)
}
