package zoneregistry_test

import (
	"testing"

	keepertest "github.com/Kellylemayianit/nexura-core/testutil/keeper"
	"github.com/Kellylemayianit/nexura-core/testutil/nullify"
	zoneregistry "github.com/Kellylemayianit/nexura-core/x/zoneregistry/module"
	"github.com/Kellylemayianit/nexura-core/x/zoneregistry/types"
	"github.com/stretchr/testify/require"
)

func TestGenesis(t *testing.T) {
	genesisState := types.GenesisState{
		Params: types.DefaultParams(),
		PortId: types.PortID,
		// this line is used by starport scaffolding # genesis/test/state
	}

	k, ctx := keepertest.ZoneregistryKeeper(t)
	zoneregistry.InitGenesis(ctx, k, genesisState)
	got := zoneregistry.ExportGenesis(ctx, k)
	require.NotNil(t, got)

	nullify.Fill(&genesisState)
	nullify.Fill(got)

	require.Equal(t, genesisState.PortId, got.PortId)

	// this line is used by starport scaffolding # genesis/test/assert
}
