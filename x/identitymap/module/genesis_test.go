package identitymap_test

import (
	"testing"

	keepertest "github.com/Kellylemayianit/nexura-core/testutil/keeper"
	"github.com/Kellylemayianit/nexura-core/testutil/nullify"
	identitymap "github.com/Kellylemayianit/nexura-core/x/identitymap/module"
	"github.com/Kellylemayianit/nexura-core/x/identitymap/types"
	"github.com/stretchr/testify/require"
)

func TestGenesis(t *testing.T) {
	genesisState := types.GenesisState{
		Params: types.DefaultParams(),

		// this line is used by starport scaffolding # genesis/test/state
	}

	k, ctx := keepertest.IdentitymapKeeper(t)
	identitymap.InitGenesis(ctx, k, genesisState)
	got := identitymap.ExportGenesis(ctx, k)
	require.NotNil(t, got)

	nullify.Fill(&genesisState)
	nullify.Fill(got)

	// this line is used by starport scaffolding # genesis/test/assert
}
