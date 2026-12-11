import Lake
open Lake DSL

package prismformal where

@[default_target]
lean_lib PrismFormal

@[default_target]
lean_exe «prism-kernels» where
  root := `Main
