package ramp_test

import (
	"testing"

	keepertest "github.com/Kellylemayianit/nexura-core/testutil/keeper"
	"github.com/Kellylemayianit/nexura-core/testutil/nullify"
	ramp "github.com/Kellylemayianit/nexura-core/x/ramp/module"
	"github.com/Kellylemayianit/nexura-core/x/ramp/types"
	"github.com/stretchr/testify/require"
)

func TestGenesis(t *testing.T) {
	genesisState := types.GenesisState{
		Params: types.DefaultParams(),

		// this line is used by starport scaffolding # genesis/test/state
	}

	k, ctx := keepertest.RampKeeper(t)
	ramp.InitGenesis(ctx, k, genesisState)
	got := ramp.ExportGenesis(ctx, k)
	require.NotNil(t, got)

	nullify.Fill(&genesisState)
	nullify.Fill(got)

	// this line is used by starport scaffolding # genesis/test/assert
}
