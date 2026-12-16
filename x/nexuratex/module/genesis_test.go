package nexuratex_test

import (
	"testing"

	keepertest "github.com/Kellylemayianit/nexura-core/testutil/keeper"
	"github.com/Kellylemayianit/nexura-core/testutil/nullify"
	nexuratex "github.com/Kellylemayianit/nexura-core/x/nexuratex/module"
	"github.com/Kellylemayianit/nexura-core/x/nexuratex/types"
	"github.com/stretchr/testify/require"
)

func TestGenesis(t *testing.T) {
	genesisState := types.GenesisState{
		Params: types.DefaultParams(),

		// this line is used by starport scaffolding # genesis/test/state
	}

	k, ctx := keepertest.NexuratexKeeper(t)
	nexuratex.InitGenesis(ctx, k, genesisState)
	got := nexuratex.ExportGenesis(ctx, k)
	require.NotNil(t, got)

	nullify.Fill(&genesisState)
	nullify.Fill(got)

	// this line is used by starport scaffolding # genesis/test/assert
}
